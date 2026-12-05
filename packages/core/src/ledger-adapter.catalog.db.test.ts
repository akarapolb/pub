/**
 * The adapter with a plan catalog that is not the default one: plans, limits and dimensions of an app's own. Skipped unless
 * TEST_DATABASE_URL names a `*_test` database.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createLedgerBilling } from "./ledger-adapter.js";
import { connectLedgerTestDb, dbTestsEnabled, disconnectLedgerTestDb } from "./ledger/test-ledger-db.js";
import { createPlanCatalog, parsePlans } from "./plans.js";
import type { BillingPort } from "./port.js";

describe.skipIf(!dbTestsEnabled)("the ledger adapter with a catalog of its own", () => {
  let db: postgres.Sql;
  let port: BillingPort;

  beforeAll(async () => {
    db = await connectLedgerTestDb();
    const plans = createPlanCatalog(parsePlans(JSON.parse(readFileSync(new URL("../../../examples/plans.json", import.meta.url), "utf8"))));
    ({ port } = createLedgerBilling({ db, product: "own-catalog", plans }));
  }, 60_000);
  afterAll(disconnectLedgerTestDb);

  const account = async (plan: string) => {
    const account_id = randomUUID();
    await port.ensureAccount({ account_id, plan });
    return account_id;
  };

  it("grants what the plan says and reports it by the plan's own name", async () => {
    const a = await account("pro");
    expect(await port.state({ account_id: a })).toMatchObject({ tier_slug: "pro", monthly_grant_credits: 300_000, effective_grant_credits: 300_000, used_credits: 0, state: "ok" });
  });

  it("treats an account on a plan the catalog does not know as being on the fallback plan", async () => {
    const a = await account("legacy-plan");
    expect(await port.state({ account_id: a })).toMatchObject({ tier_slug: "free", monthly_grant_credits: 1000 });
  });

  it("refuses when the balance is short and names the next plan up of this catalog", async () => {
    const a = await account("free");
    const r = await port.authorize({ account_id: a, estimate_credits: 1001 });
    expect(r).toMatchObject({ allowed: false, reason: "insufficient_credits" });
    if (r.allowed) throw new Error("expected a refusal");
    expect(r.message).toContain("Your Free wallet is exhausted");
    expect(r.message).toContain("Upgrade to Pro for 300,000 credits/month.");
  });

  it("names no plan up from the top of the ladder, and never refuses a plan with no credit limit", async () => {
    const top = await account("enterprise");
    expect(await port.authorize({ account_id: top, estimate_credits: 10 ** 12 })).toEqual({ allowed: true });
    expect(await port.state({ account_id: top })).toMatchObject({ tier_slug: "enterprise", monthly_grant_credits: -1, state: "ok" });
  });

  it("counts calls in flight for a dimension named concurrent_*, and frees a slot on release", async () => {
    const a = await account("free");
    const first = await port.acquireRate({ account_id: a, dimension: "concurrent_requests" });
    const second = await port.acquireRate({ account_id: a, dimension: "concurrent_requests" });
    expect(first.allowed && second.allowed).toBe(true);
    expect(await port.acquireRate({ account_id: a, dimension: "concurrent_requests" })).toMatchObject({ allowed: false, reason: "rate_limited" });
    if (first.allowed) first.release();
    expect(await port.acquireRate({ account_id: a, dimension: "concurrent_requests" })).toMatchObject({ allowed: true });
  });

  it("counts calls in a rolling minute for any other dimension, by weight", async () => {
    const a = await account("free");
    expect(await port.acquireRate({ account_id: a, dimension: "requests_per_minute", weight: 29 })).toMatchObject({ allowed: true });
    expect(await port.acquireRate({ account_id: a, dimension: "requests_per_minute", weight: 1 })).toMatchObject({ allowed: true });
    expect(await port.acquireRate({ account_id: a, dimension: "requests_per_minute", weight: 1 })).toMatchObject({ allowed: false });
  });

  it("does not limit a dimension the plan does not mention", async () => {
    const a = await account("free");
    for (let i = 0; i < 50; i++) expect(await port.acquireRate({ account_id: a, dimension: "webhook_per_minute" })).toMatchObject({ allowed: true });
  });

  it("changes plan to one of the catalog and says no to one it does not have", async () => {
    const a = await account("free");
    expect(await port.applyPlan({ account_id: a, plan: "pro", new_cycle: true })).toBe(true);
    expect(await port.state({ account_id: a })).toMatchObject({ tier_slug: "pro", monthly_grant_credits: 300_000 });
    expect(await port.applyPlan({ account_id: a, plan: "gold" })).toBe(false);
    expect(await port.state({ account_id: a })).toMatchObject({ tier_slug: "pro" });
  });
});
