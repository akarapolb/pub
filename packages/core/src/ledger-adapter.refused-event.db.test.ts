/**
 * An event never costs a charge: when the ledger will not keep the description of a charge, the adapter makes the charge
 * without it. The ledger's own check is replaced here so it can be made to refuse; every other failure must still be a
 * failure. Skipped unless TEST_DATABASE_URL names a `*_test` database.
 */
import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { createLedgerBilling } from "./ledger-adapter.js";
import { findAccount, openAccount } from "./ledger/ledger.js";
import { connectLedgerTestDb, dbTestsEnabled, disconnectLedgerTestDb } from "./ledger/test-ledger-db.js";
import { listUsage } from "./ledger/usage.js";
import type { BillingPort } from "./port.js";

const mode = vi.hoisted(() => ({ fail: null as null | "invalid" | "boom" }));

vi.mock("./ledger/usage-event.js", async (original) => {
  const real = await original<typeof import("./ledger/usage-event.js")>();
  return {
    ...real,
    prepareUsageEvent: (e: Parameters<typeof real.prepareUsageEvent>[0]) => {
      if (mode.fail === "invalid") throw new real.InvalidUsageEvent("the ledger will not keep this one");
      if (mode.fail === "boom") throw new Error("something else broke");
      return real.prepareUsageEvent(e);
    },
  };
});

describe.skipIf(!dbTestsEnabled)("a charge whose event the ledger will not keep", () => {
  let db: postgres.Sql;
  let port: BillingPort;

  beforeAll(async () => {
    db = await connectLedgerTestDb();
    ({ port } = createLedgerBilling({ db, product: "refused" }));
  }, 60_000);
  afterAll(disconnectLedgerTestDb);
  afterEach(() => {
    mode.fail = null;
    vi.restoreAllMocks();
  });

  const signUp = async () => {
    const external_id = randomUUID();
    await openAccount(db, { product: "refused", external_id, plan: { name: "personal", credits: 100, started_at: new Date(Date.now() - 3_600_000) } });
    return external_id;
  };
  const described = (account_id: string, key: string, credits = 10) =>
    port.recordUsage({
      kind: "run", account_id, idempotency_key: key, credits,
      detail: { model: "m", meter: { vendor_usd: 0.001, cost_usd: 0.002, price_source: "canonical", rate_card: "m@2026-01-01" } },
    });
  const state = async (external_id: string) => {
    const id = (await findAccount(db, "refused", external_id))!.id;
    return { events: await listUsage(db, id), used: (await port.state({ account_id: external_id })).used_credits };
  };

  it("is made without the event, and says so", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await signUp();
    mode.fail = "invalid";
    await described(a, "r1");
    expect(await state(a)).toEqual({ events: [], used: 10 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("usage event for run:r1 was not kept, the charge was made without it"), "the ledger will not keep this one");
  });

  it("is made once, and a later try with the same key is the same charge", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await signUp();
    mode.fail = "invalid";
    await described(a, "r2");
    mode.fail = null;
    await described(a, "r2");
    expect(await state(a)).toEqual({ events: [], used: 10 });
  });

  it("is made with its event as usual once the ledger will keep it", async () => {
    const a = await signUp();
    await described(a, "r3");
    const { events, used } = await state(a);
    expect(used).toBe(10);
    expect(events).toHaveLength(1);
  });

  it("is lost as any charge is when something else fails: the failure is reported and nothing is half done", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const a = await signUp();
    mode.fail = "boom";
    await expect(described(a, "r4")).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("recordUsage(run) failed"), "something else broke");
    expect(await state(a)).toEqual({ events: [], used: 0 });
  });
});
