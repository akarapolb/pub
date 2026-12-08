/**
 * What the ledger adapter decides for itself, on a real Postgres: how keys, rounding and unknown accounts are
 * handled, the refusal wording, plans with no credit limit, the rate buckets and the two jobs. What every
 * implementation must do is in conformance/. Skipped unless TEST_DATABASE_URL names a `*_test` database.
 */
import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { PRICING_TIERS, createPlanCatalog, meterRun, tierBySlug, type TierSlug } from "./index.js";
import { onBillingEvent, type BillingEvent } from "./events.js";
import { createLedgerBilling } from "./ledger-adapter.js";
import { AccountNotFound, IdempotencyConflict, findAccount, grant, openAccount } from "./ledger/ledger.js";
import { rebaselineAccount } from "./ledger/rebaseline.js";
import { connectLedgerTestDb, dbTestsEnabled, disconnectLedgerTestDb } from "./ledger/test-ledger-db.js";
import { listUsage } from "./ledger/usage.js";
import type { BillingJobs, BillingPort } from "./port.js";

const DAY = 24 * 60 * 60 * 1000;
const anchor = new Date("2026-03-01T00:00:00Z");
const plus = (d: Date, days: number) => new Date(d.getTime() + days * DAY);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const PERSONAL = tierBySlug("personal")!;
const STUDIO = tierBySlug("studio")!;

describe.skipIf(!dbTestsEnabled)("the ledger adapter", () => {
  let db: postgres.Sql;
  let clock: Date | null = null;
  let port: BillingPort;
  let jobs: BillingJobs;
  let seen: BillingEvent[] = [];
  let unsubscribe = () => {};

  beforeAll(async () => {
    db = await connectLedgerTestDb();
    ({ port, jobs } = createLedgerBilling({ db, product: "adapter", now: () => clock ?? new Date() }));
  }, 60_000);
  afterAll(disconnectLedgerTestDb);
  beforeEach(() => {
    seen = [];
    unsubscribe = onBillingEvent((e) => {
      seen.push(e);
    });
  });
  afterEach(() => {
    unsubscribe();
    clock = null;
    vi.restoreAllMocks();
    vi.useRealTimers();
    delete process.env.BILLING_SOFT_LIMITS;
  });

  type EventOf<T extends BillingEvent["type"]> = Extract<BillingEvent, { type: T }>;
  const eventsOf = <T extends "balance.exhausted" | "balance.overdrawn" | "balance.drifted" | "rate.limited">(type: T, account_id: string): EventOf<T>[] =>
    seen.filter((e): e is EventOf<T> => e.type === type && "account_id" in e && e.account_id === account_id);

  const signUp = async (plan = "personal", startedAt = new Date(Date.now() - 3_600_000), product = "adapter") => {
    const external_id = randomUUID();
    await openAccount(db, { product, external_id, plan: { name: plan, credits: tierBySlug(plan)!.monthly_grant_credits, started_at: startedAt } });
    return external_id;
  };
  const run = (account_id: string, credits: number, idempotency_key: string = randomUUID()) =>
    port.recordUsage({ kind: "run", account_id, idempotency_key, credits });
  const topup = (account_id: string, credits: number, idempotency_key: string = randomUUID()) =>
    port.grant({ account_id, credits, reason: "topup", idempotency_key });
  const authorize = (account_id: string, estimate_credits: number) => port.authorize({ account_id, estimate_credits });
  /** A lost write: the first cycle's grant holds `credits` more than its entries say. */
  const corrupt = (external_id: string, credits: number, product = "adapter") => db`
    update ledger_grants set remaining = remaining + ${credits}
     where id = (select g.id from ledger_grants g join ledger_accounts a on a.id = g.account_id
                  where a.product = ${product} and a.external_id = ${external_id} and g.source = 'plan' order by g.effective_at limit 1)`;
  /** The exact balance, through the port: it covers `n` and not one more. */
  async function balanceIs(account_id: string, n: number) {
    expect(await authorize(account_id, n), `the balance should cover ${n}`).toEqual({ allowed: true });
    expect(await authorize(account_id, n + 1), `the balance should be exactly ${n}`).toMatchObject({ allowed: false });
  }

  describe("keys", () => {
    it("keeps a run, a usage charge, a grant and a plan change apart when their keys are the same", async () => {
      const a = await signUp();
      await run(a, 10, "same");
      await port.recordUsage({ kind: "usage", account_id: a, idempotency_key: "same", credits: 5, meter_sku: "x" });
      await topup(a, 20, "same");
      await expect(port.applyPlan({ account_id: a, plan: "personal", idempotency_key: "same" })).resolves.toBe(true);
      await balanceIs(a, 100 - 10 - 5 + 20);
    });

    it("charges and credits what arrives with no key every time, since it cannot be recognised", async () => {
      const a = await signUp();
      await run(a, 10, "");
      await run(a, 10, "");
      await topup(a, 7, "");
      await topup(a, 7, "");
      await balanceIs(a, 100 - 20 + 14);
    });

    it("applies a plan change without a key every time, and one with a key once", async () => {
      const a = await signUp();
      await expect(port.applyPlan({ account_id: a, plan: "studio" })).resolves.toBe(true);
      await expect(port.applyPlan({ account_id: a, plan: "studio" })).resolves.toBe(true);
      const buy = { account_id: a, plan: "standard", new_cycle: true, idempotency_key: "evt_9" };
      await port.applyPlan(buy);
      await run(a, 1000);
      await port.applyPlan(buy);
      await balanceIs(a, tierBySlug("standard")!.monthly_grant_credits - 1000);
      await expect(port.applyPlan({ ...buy, plan: "growth" })).rejects.toBeInstanceOf(IdempotencyConflict);
    });

    it("reports an overdraft once for a charge that is delivered twice", async () => {
      const a = await signUp();
      await run(a, 150, "r1");
      await run(a, 150, "r1");
      await sleep(100);
      expect(eventsOf("balance.overdrawn", a)).toEqual([{ type: "balance.overdrawn", account_id: a, balance_before: 100, cost: 150 }]);
    });
  });

  describe("amounts", () => {
    it("rounds a run's cost up and an estimate up, so whole credits cover one exactly when they cover the other", async () => {
      const a = await signUp();
      await run(a, 10.2);
      await balanceIs(a, 89);
      expect(await authorize(a, 88.5)).toEqual({ allowed: true });
      expect(await authorize(a, 89.5)).toMatchObject({ allowed: false });
    });

    it("lets an estimate that is not a number or is negative through, and refuses one that is infinite", async () => {
      const a = await signUp();
      expect(await authorize(a, Number.NaN)).toEqual({ allowed: true });
      expect(await authorize(a, -3)).toEqual({ allowed: true });
      expect(await authorize(a, Number.POSITIVE_INFINITY)).toMatchObject({ allowed: false });
    });

    it("treats a grant of nothing as nothing, and refuses one that is fractional or not a number", async () => {
      const a = await signUp();
      await expect(topup(a, 0)).resolves.toBeUndefined();
      await expect(topup(a, 2.5)).rejects.toThrow(/whole number/);
      await expect(topup(a, Number.NaN)).rejects.toThrow(/whole number/);
      await expect(topup(a, Number.POSITIVE_INFINITY)).rejects.toThrow(/whole number/);
      await balanceIs(a, 100);
    });

    it("counts promos and refunds given in the cycle with its top-ups", async () => {
      const a = await signUp();
      await port.grant({ account_id: a, credits: 30, reason: "promo", idempotency_key: randomUUID() });
      await port.grant({ account_id: a, credits: 20, reason: "refund", idempotency_key: randomUUID() });
      expect(await port.state({ account_id: a })).toMatchObject({ adjustments_credits: 50, effective_grant_credits: 150, used_credits: 0 });
    });
  });

  describe("accounts billing has not been told about", () => {
    it("says so for everything that has to be right, naming the account", async () => {
      const ghost = randomUUID();
      const none = { account_id: ghost };
      for (const attempt of [
        () => authorize(ghost, 1),
        () => port.state(none),
        () => port.periodStart(none),
        () => port.parity(none),
        () => topup(ghost, 5),
        () => port.applyPlan({ account_id: ghost, plan: "studio" }),
      ]) {
        const error = await attempt().then(() => null, (e: unknown) => e);
        expect(error).toBeInstanceOf(AccountNotFound);
        expect((error as Error).message).toContain(ghost);
      }
    });

    it("never rejects a charge for one: it warns, and the charge is lost", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await expect(run(randomUUID(), 5)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("recordUsage(run) failed"), expect.stringContaining("does not exist"));
    });

    it("holds it to the Free trial's limits", async () => {
      const ghost = randomUUID();
      for (let i = 0; i < PERSONAL.rate_limits.concurrent_runs; i++) {
        expect((await port.acquireRate({ account_id: ghost, dimension: "concurrent_runs" })).allowed).toBe(true);
      }
      expect(await port.acquireRate({ account_id: ghost, dimension: "concurrent_runs" })).toMatchObject({ allowed: false });
    });

    it("leaves an account on its plan when asked to start it on another", async () => {
      const a = await signUp("studio");
      await port.ensureAccount({ account_id: a, plan: "personal" });
      await port.ensureAccount({ account_id: a, plan: "personal" });
      expect(await port.state({ account_id: a })).toMatchObject({ tier_slug: "studio", monthly_grant_credits: STUDIO.monthly_grant_credits });
    });

    it("stops using an id the ledger no longer knows, and picks the account up again under its new one", async () => {
      const external_id = randomUUID();
      const first = await openAccount(db, { product: "adapter", external_id });
      await expect(port.state({ account_id: external_id })).resolves.toMatchObject({ monthly_grant_credits: 0 });
      await db`delete from ledger_accounts where id = ${first.id}`;
      await expect(port.state({ account_id: external_id })).rejects.toBeInstanceOf(AccountNotFound);
      await openAccount(db, { product: "adapter", external_id, plan: { name: "studio", credits: 1000, started_at: new Date() } });
      await expect(port.state({ account_id: external_id })).resolves.toMatchObject({ tier_slug: "studio", monthly_grant_credits: 1000 });
    });

    describe("one that was started over", () => {
      /** A warm adapter that knows the account's id, and the books the account is started over on. */
      async function warm() {
        const external_id = await signUp();
        await run(external_id, 10);
        const old = (await findAccount(db, "adapter", external_id))!.id;
        const start = async (balance: number, used: number) =>
          rebaselineAccount(db, { product: "adapter", external_id, plan: "personal", plan_grant: 100, cycle_start: new Date(Date.now() - 3_600_000), balance, adjustments: 0, used });
        return { external_id, old, start };
      }

      it("takes a charge that arrives with the old id in hand, on the new account, and does not lose it", async () => {
        const { external_id, old, start } = await warm();
        const r = await start(70, 30);
        expect(r).toMatchObject({ kind: "rebaselined", retired_id: old });
        await run(external_id, 5);
        expect(await port.state({ account_id: external_id })).toMatchObject({ used_credits: 35 });
        // And what is booked is in the new account's books, and none in the old one's.
        expect((await findAccount(db, "adapter", external_id))?.id).toBe((r as { account_id: string }).account_id);
        expect(Number((await db<{ n: string }[]>`select count(*) as n from ledger_entries where account_id = ${old} and kind = 'usage'`)[0]?.n)).toBe(1);
      });

      it("takes a top-up, a plan change, a decision and a read the same way", async () => {
        for (const act of [
          async (id: string) => { await port.grant({ account_id: id, credits: 50, reason: "topup", idempotency_key: randomUUID() }); },
          async (id: string) => { expect(await port.applyPlan({ account_id: id, plan: "studio", idempotency_key: randomUUID() })).toBe(true); },
          async (id: string) => { expect(await port.authorize({ account_id: id, estimate_credits: 10 })).toEqual({ allowed: true }); },
          async (id: string) => { expect(await port.periodStart({ account_id: id })).toBeInstanceOf(Date); },
          async (id: string) => { expect((await port.parity({ account_id: id })).column_balance).toBe(70); },
        ]) {
          const { external_id, start } = await warm();
          await start(70, 30);
          await act(external_id);
        }
      }, 30_000);

      it("keeps the plan limits of the new account, and not the free trial's, for a rate check made with the old id", async () => {
        const external_id = await signUp("studio");
        await run(external_id, 10);
        await rebaselineAccount(db, { product: "adapter", external_id, plan: "studio", plan_grant: 1000, cycle_start: new Date(Date.now() - 3_600_000), balance: 900, adjustments: 0, used: 100 });
        for (let i = 0; i < PERSONAL.rate_limits.concurrent_runs + 1; i++) {
          expect((await port.acquireRate({ account_id: external_id, dimension: "concurrent_runs" })).allowed).toBe(true);
        }
      });

      it("still says an account is not there when it is not, and does not go round again for one that was never replaced", async () => {
        const { external_id, old } = await warm();
        await expect(port.state({ account_id: randomUUID() })).rejects.toBeInstanceOf(AccountNotFound);
        // The account itself is untouched by a failed ask for another.
        expect((await findAccount(db, "adapter", external_id))?.id).toBe(old);
        await expect(port.state({ account_id: external_id })).resolves.toMatchObject({ used_credits: 10 });
      });
    });
  });

  describe("refusing", () => {
    const hint = (label: string, credits: number) => ` Upgrade to ${label} for ${credits.toLocaleString()} credits/month.`;

    it("gives the wallet's words, with the next plan up, and reports what it would have added", async () => {
      const a = await signUp();
      await run(a, 60);
      const r = await authorize(a, 70);
      const upgrade = hint(STUDIO.label, STUDIO.monthly_grant_credits);
      expect(r).toEqual({
        allowed: false,
        reason: "insufficient_credits",
        message: `Your ${PERSONAL.label} wallet is exhausted. Used 60 of 100 effective credits this period; this run would add ~70 more.${upgrade}`,
      });
      expect(eventsOf("balance.exhausted", a)).toEqual([{
        type: "balance.exhausted", account_id: a, plan_slug: "personal", plan_label: PERSONAL.label,
        used: 60, effective_grant: 100, base_grant: 100, adjustments: 0, estimate: 70, overage: 30, upgrade_hint: upgrade,
      }]);
    });

    it("counts top-ups in the effective grant it quotes", async () => {
      const a = await signUp();
      await topup(a, 50);
      await run(a, 140);
      const r = await authorize(a, 30);
      expect(r).toMatchObject({ allowed: false });
      if (r.allowed) throw new Error("expected a refusal");
      expect(r.message).toContain("Used 140 of 150 effective credits this period; this run would add ~30 more.");
    });

    it("suggests no upgrade when the next plan up grants no more", async () => {
      const advance = tierBySlug("advance")!;
      const a = await signUp("advance");
      await run(a, advance.monthly_grant_credits);
      const r = await authorize(a, 1);
      if (r.allowed) throw new Error("expected a refusal");
      expect(r.message).not.toContain("Upgrade");
      expect(eventsOf("balance.exhausted", a)[0]).toMatchObject({ plan_slug: "advance", upgrade_hint: "" });
    });

    it("lets the run through with a warning and no event when the wallet is switched to soft", async () => {
      process.env.BILLING_SOFT_LIMITS = "1";
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const a = await signUp();
      expect(await authorize(a, 500)).toEqual({ allowed: true });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("would refuse"));
      expect(eventsOf("balance.exhausted", a)).toEqual([]);
    });
  });

  describe("a plan with no credit limit", () => {
    it("is never refused or reported overdrawn, and reads as the wallet reads it", async () => {
      const unlimited = { ...tierBySlug("enterprise")!, slug: "unlimited-test" as TierSlug, monthly_grant_credits: -1 };
      const usual = port;
      ({ port } = createLedgerBilling({
        db, product: "adapter", now: () => clock ?? new Date(),
        plans: createPlanCatalog([...PRICING_TIERS, unlimited], { fallback: "personal" }),
      }));
      try {
        const a = randomUUID();
        await port.ensureAccount({ account_id: a, plan: "unlimited-test" });
        await run(a, 500);
        expect(await authorize(a, 1_000_000)).toEqual({ allowed: true });
        expect(await port.state({ account_id: a })).toEqual({
          tier_slug: "unlimited-test", monthly_grant_credits: -1, adjustments_credits: 0, effective_grant_credits: -1,
          used_credits: 0, pct_used: 0, state: "ok", source: "column", available_credits: -1,
        });
        await sleep(100);
        expect(eventsOf("balance.overdrawn", a)).toEqual([]);
        expect(eventsOf("balance.exhausted", a)).toEqual([]);
      } finally {
        port = usual;
      }
    });
  });

  describe("rate limits", () => {
    it("come from the account's own plan", async () => {
      expect(STUDIO.rate_limits.concurrent_runs).toBeGreaterThan(PERSONAL.rate_limits.concurrent_runs);
      const free = await signUp();
      const studio = await signUp("studio");
      for (let i = 0; i < PERSONAL.rate_limits.concurrent_runs; i++) {
        await port.acquireRate({ account_id: free, dimension: "concurrent_runs" });
        await port.acquireRate({ account_id: studio, dimension: "concurrent_runs" });
      }
      expect(await port.acquireRate({ account_id: free, dimension: "concurrent_runs" })).toMatchObject({ allowed: false });
      expect((await port.acquireRate({ account_id: studio, dimension: "concurrent_runs" })).allowed).toBe(true);
    });

    it("free a slot once, however often it is released", async () => {
      const a = await signUp();
      const held = [];
      for (let i = 0; i < PERSONAL.rate_limits.concurrent_runs; i++) held.push(await port.acquireRate({ account_id: a, dimension: "concurrent_runs" }));
      const first = held[0];
      if (!first?.allowed) throw new Error("expected a slot");
      first.release();
      first.release();
      expect((await port.acquireRate({ account_id: a, dimension: "concurrent_runs" })).allowed).toBe(true);
      expect(await port.acquireRate({ account_id: a, dimension: "concurrent_runs" })).toMatchObject({ allowed: false });
    });

    it("weigh what a call uses in the rolling dimensions", async () => {
      const a = await signUp();
      const limit = PERSONAL.rate_limits.tokens_per_minute;
      expect((await port.acquireRate({ account_id: a, dimension: "tokens_per_minute", weight: limit - 1 })).allowed).toBe(true);
      expect(await port.acquireRate({ account_id: a, dimension: "tokens_per_minute", weight: 2 })).toMatchObject({ allowed: false });
      expect((await port.acquireRate({ account_id: a, dimension: "tokens_per_minute", weight: 1 })).allowed).toBe(true);
      expect(eventsOf("rate.limited", a)[0]).toMatchObject({ dimension: "tokens_per_minute", limit, load: limit - 1, weight: 2, plan_label: PERSONAL.label });
    });

    it("forget a minute later", async () => {
      vi.useFakeTimers({ toFake: ["Date"] });
      const a = await signUp();
      for (let i = 0; i < PERSONAL.rate_limits.runs_per_minute; i++) await port.acquireRate({ account_id: a, dimension: "runs_per_minute" });
      const refused = await port.acquireRate({ account_id: a, dimension: "runs_per_minute" });
      expect(refused).toMatchObject({ allowed: false, message: expect.stringContaining(`${PERSONAL.rate_limits.runs_per_minute.toLocaleString()}/min`) });
      vi.setSystemTime(Date.now() + 61_000);
      expect((await port.acquireRate({ account_id: a, dimension: "runs_per_minute" })).allowed).toBe(true);
    });

    it("do not apply to a plan with none", async () => {
      expect(tierBySlug("enterprise")!.rate_limits.runs_per_minute).toBeLessThan(0);
      const a = await signUp("enterprise");
      for (let i = 0; i < 100; i++) expect((await port.acquireRate({ account_id: a, dimension: "runs_per_minute" })).allowed).toBe(true);
    });
  });

  describe("where events go", () => {
    it("to the emitter it was given, all four kinds, and none to the product's own bus", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const heard: BillingEvent[] = [];
      const product = "adapter-emit";
      const mine = createLedgerBilling({ db, product, emit: (e) => void heard.push(e) });
      const a = await signUp("personal", new Date(Date.now() - 3_600_000), product);
      await mine.port.recordUsage({ kind: "run", account_id: a, idempotency_key: "big", credits: 130 });
      expect(await mine.port.authorize({ account_id: a, estimate_credits: 10 })).toMatchObject({ allowed: false });
      for (let i = 0; i < PERSONAL.rate_limits.concurrent_runs; i++) await mine.port.acquireRate({ account_id: a, dimension: "concurrent_runs" });
      expect(await mine.port.acquireRate({ account_id: a, dimension: "concurrent_runs" })).toMatchObject({ allowed: false });
      await corrupt(a, 5, product);
      await mine.jobs.reconcile();
      expect([...new Set(heard.map((e) => e.type))].sort()).toEqual(["balance.drifted", "balance.exhausted", "balance.overdrawn", "rate.limited"]);
      expect(seen.filter((e) => "account_id" in e && e.account_id === a)).toEqual([]);
    });
  });

  describe("pricing", () => {
    it("is the meter's, with no round trip", () => {
      const input = { account_id: "t", model_id: "claude-sonnet-4-5", input_tokens: 12_000, output_tokens: 3_000 };
      expect(port.price(input)).toEqual(meterRun(input));
    });
  });

  describe("under load", () => {
    it("keeps the books exact when charges, top-ups, reads and a plan change all arrive at once", async () => {
      const a = await signUp();
      const work: Promise<unknown>[] = [];
      for (let i = 0; i < 20; i++) work.push(run(a, 3, `r${i}`));
      for (let i = 0; i < 10; i++) work.push(topup(a, 10, `g${i}`));
      for (let i = 0; i < 10; i++) work.push(authorize(a, 1), port.state({ account_id: a }));
      work.push(port.applyPlan({ account_id: a, plan: "personal" }));
      await Promise.all(work);
      await balanceIs(a, 100 - 60 + 100);
      expect(await port.parity({ account_id: a })).toMatchObject({ delta: 0, drift: false, column_balance: 140, derived_balance: 140 });
      // Fifty requests at one account take turns: two seconds on a busy machine, which the default five is too close to.
    }, 30_000);
  });

  describe("the jobs", () => {
    /** An adapter of its own, so counts cover only the accounts a test made. */
    const isolated = (opts: { pageSize?: number } = {}) => {
      const product = `jobs-${randomUUID().slice(0, 8)}`;
      return { product, ...createLedgerBilling({ db, product, now: () => clock ?? new Date(), ...opts }) };
    };
    /** A plan grant for the cycle after the first already exists, so renewing that account fails. */
    const poison = async (product: string) => {
      const external_id = await signUp("personal", anchor, product);
      const [row] = await db<{ id: string }[]>`select id from ledger_accounts where product = ${product} and external_id = ${external_id}`;
      await grant(db, { account_id: row!.id, key: "early", source: "plan", credits: 5, period_start: plus(anchor, 30), effective_at: plus(anchor, 30), expires_at: plus(anchor, 60), now: anchor });
      return external_id;
    };

    it("renews what is due, skips what is not, counts what failed and warns about it", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const j = isolated();
      const due = await signUp("personal", anchor, j.product);
      const broken = await poison(j.product);
      await signUp("personal", plus(anchor, 20), j.product);
      // Another product's account is due too, in the same ledger; its own job renews it.
      const other = `${j.product}-other`;
      await signUp("personal", anchor, other);
      expect(await j.jobs.renewGrants(plus(anchor, 31))).toEqual({ examined: 2, reset: 1, skipped: 0, errored: 1 });
      expect(warn).toHaveBeenCalledWith(expect.stringContaining(`renewing ${broken} failed`));
      const [lots] = await db<{ n: string }[]>`
        select count(*) as n from ledger_grants g join ledger_accounts a on a.id = g.account_id where a.product = ${other} and g.source = 'plan'`;
      expect(Number(lots?.n)).toBe(1);
      clock = plus(anchor, 32);
      await expect(j.port.periodStart({ account_id: due })).resolves.toEqual(plus(anchor, 30));
      await expect(j.port.periodStart({ account_id: broken })).rejects.toThrow();
    });

    it("reconciles every account across pages, reports each that drifted once, and counts one it cannot read", async () => {
      vi.spyOn(console, "warn").mockImplementation(() => {});
      const j = isolated({ pageSize: 2 });
      clock = plus(anchor, 31);
      const fine = [await signUp("personal", plus(anchor, 20), j.product), await signUp("personal", plus(anchor, 21), j.product), await signUp("personal", plus(anchor, 22), j.product)];
      const drifted = [await signUp("personal", plus(anchor, 23), j.product), await signUp("personal", plus(anchor, 24), j.product)];
      const unreadable = await poison(j.product);
      for (const account of drifted) {
        await j.port.recordUsage({ kind: "run", account_id: account, idempotency_key: "u", credits: 30 });
        await corrupt(account, 5, j.product);
      }
      const summary = await j.jobs.reconcile();
      expect(summary).toMatchObject({ examined: 6, drifted: 2, errored: 1 });
      const byId = (x: string, y: string) => (x < y ? -1 : x > y ? 1 : 0);
      expect([...summary.drifts].sort((x, y) => byId(x.account_id, y.account_id))).toEqual(
        [...drifted].sort(byId).map((account_id) => ({ account_id, column: 75, derived: 70, delta: 5 })),
      );
      for (const account of drifted) {
        expect(eventsOf("balance.drifted", account)).toEqual([{ type: "balance.drifted", account_id: account, column: 75, derived: 70, delta: 5, grant: 100, adjustments: 0, used: 30 }]);
      }
      for (const account of [...fine, unreadable]) expect(eventsOf("balance.drifted", account)).toHaveLength(0);
    });
  });

  describe("parity", () => {
    it("compares what the grants hold with what their entries add up to, and says what the cycle took", async () => {
      const a = await signUp();
      await run(a, 30);
      await topup(a, 20);
      expect(await port.parity({ account_id: a })).toEqual({
        column_balance: 90, derived_balance: 90, delta: 0, drift: false, credits_per_month: 100, used_this_period: 30, adj_this_period: 20,
      });
      await corrupt(a, 5);
      expect(await port.parity({ account_id: a })).toEqual({
        column_balance: 95, derived_balance: 90, delta: 5, drift: true, credits_per_month: 100, used_this_period: 30, adj_this_period: 20,
      });
    });

    it("calls the books drifted when a grant that has expired no longer adds up, though the balance still does", async () => {
      const a = await signUp("personal", anchor);
      clock = plus(anchor, 5);
      await run(a, 30);
      await corrupt(a, 5);
      clock = plus(anchor, 31);
      expect(await port.parity({ account_id: a })).toMatchObject({ column_balance: 100, derived_balance: 100, delta: 0, drift: true });
    });
  });

  describe("usage events", () => {
    const priced = (o: Record<string, unknown> = {}) => ({ vendor_usd: 0.0009, cost_usd: 0.001035, price_source: "canonical", rate_card: "claude-sonnet-4-6@2026-04-01", ...o });
    const detail = (o: Record<string, unknown> = {}) => ({
      model: "claude-sonnet-4-6", quantities: { input_tokens: 1000, output_tokens: 100 }, meter: priced(), dimensions: { workspace_id: "w1", agent_id: "a1" }, ...o,
    });
    const described = (account_id: string, credits: number, key: string = randomUUID(), d: unknown = detail()) =>
      port.recordUsage({ kind: "run", account_id, idempotency_key: key, credits, detail: d as never });
    const kept = async (external_id: string) => listUsage(db, (await findAccount(db, "adapter", external_id))!.id);

    it("keeps what the meter worked out with a run, in whole micro-dollars, with the credits it took", async () => {
      const a = await signUp();
      await described(a, 11);
      expect(await kept(a)).toEqual([expect.objectContaining({
        meter: "run", model: "claude-sonnet-4-6", rate_card: "claude-sonnet-4-6@2026-04-01", price_source: "canonical", credits: 11,
        vendor_usd_micros: 900, price_usd_micros: 1_035, margin_usd_micros: 135, quantities: { input_tokens: 1000, output_tokens: 100 },
        dimensions: { workspace_id: "w1", agent_id: "a1" }, ref: null,
      })]);
      await balanceIs(a, 89);
    });

    it("keeps a usage charge's sku as its meter, and its ref", async () => {
      const a = await signUp();
      const d = detail({ model: "text-embedding-3-small", quantities: { input_tokens: 20 }, meter: priced({ vendor_usd: 0.0000004, cost_usd: 0.00000046 }) });
      await port.recordUsage({ kind: "usage", account_id: a, idempotency_key: "kb-1", credits: 1, meter_sku: "kb_search_embed", ref: { collection: "docs" }, detail: d as never });
      expect(await kept(a)).toEqual([expect.objectContaining({ meter: "kb_search_embed", model: "text-embedding-3-small", credits: 1, vendor_usd_micros: 0, ref: { collection: "docs" } })]);
    });

    it("rounds a usage charge's credits as it charges them, and keeps the event with the credits that were taken", async () => {
      const a = await signUp();
      await port.recordUsage({ kind: "usage", account_id: a, idempotency_key: "kb-2", credits: 0.2, meter_sku: "kb_search_embed", detail: detail() as never });
      expect((await kept(a))[0]!.credits).toBe(1);
      await port.recordUsage({ kind: "usage", account_id: a, idempotency_key: "kb-3", credits: 2.6, meter_sku: "kb_search_embed", detail: detail() as never });
      expect((await kept(a)).map((e) => e.credits).sort()).toEqual([1, 3]);
    });

    it("takes the credits and records nothing for a charge that came without a description", async () => {
      const a = await signUp();
      await run(a, 10);
      expect(await kept(a)).toEqual([]);
      await balanceIs(a, 90);
    });

    it("takes the credits, says so, and records nothing when what the meter worked out is not money", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      const a = await signUp();
      await described(a, 10, "bad-1", detail({ meter: priced({ vendor_usd: Number.NaN }) }));
      await described(a, 10, "bad-2", detail({ meter: priced({ price_source: "" }) }));
      expect(await kept(a)).toEqual([]);
      await balanceIs(a, 80);
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("run:bad-1 could not be used"));
      expect(warn).toHaveBeenCalledWith(expect.stringContaining("run:bad-2 could not be used"));
    });

    it("says nothing when there was no description to use", async () => {
      const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
      await run(await signUp(), 10);
      expect(warn).not.toHaveBeenCalled();
    });

    it("keeps one event when a charge's key arrives twice, as it takes the credits once", async () => {
      const a = await signUp();
      await described(a, 11, "once");
      await described(a, 11, "once", detail({ model: "other" }));
      await Promise.all([described(a, 5, "twice"), described(a, 5, "twice")]);
      expect((await kept(a)).map((e) => [e.credits, e.model]).sort()).toEqual([[11, "claude-sonnet-4-6"], [5, "claude-sonnet-4-6"]].sort());
      await balanceIs(a, 84);
    });

    it("dates the event at the clock the charge is booked at, so it falls in the cycle it was charged in", async () => {
      const a = await signUp("personal", anchor);
      clock = plus(anchor, 5);
      await described(a, 11);
      expect((await kept(a))[0]!.occurred_at).toEqual(plus(anchor, 5));
    });

    it("keeps the event of a charge that overdraws, and reports the overdraft as before", async () => {
      const a = await signUp();
      await described(a, 150, "big");
      await sleep(100);
      expect((await kept(a))[0]).toMatchObject({ credits: 150 });
      expect(eventsOf("balance.overdrawn", a)).toEqual([{ type: "balance.overdrawn", account_id: a, balance_before: 100, cost: 150 }]);
    });

    it("keeps the event of a charge made with the id of an account that has been started over, with the new account", async () => {
      const external_id = await signUp();
      await run(external_id, 10);
      const old = (await findAccount(db, "adapter", external_id))!.id;
      const r = await rebaselineAccount(db, { product: "adapter", external_id, plan: "personal", plan_grant: 100, cycle_start: new Date(Date.now() - 3_600_000), balance: 70, adjustments: 0, used: 30 });
      if (r.kind !== "rebaselined") throw new Error(r.kind);
      await described(external_id, 5);
      expect(await listUsage(db, r.account_id)).toEqual([expect.objectContaining({ credits: 5 })]);
      expect(await listUsage(db, old)).toEqual([]);
    });
  });
});
