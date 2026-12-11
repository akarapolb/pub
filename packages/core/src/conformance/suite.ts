/**
 * What every implementation of the billing port must do, written against the port alone. An
 * implementation supplies a harness for what the port cannot make for itself: accounts, history, drift.
 */
import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { tierBySlug } from "../index.js";
import { onBillingEvent, type BillingEvent } from "../events.js";
import type { BillingJobs, BillingPort } from "../port.js";

export interface BillingHarness {
  port: BillingPort;
  jobs: BillingJobs;
  /** An account as sign-up leaves it: on the plan's grant, nothing used, first cycle started at `startedAt` (default an hour ago). */
  signUp(opts?: { plan?: string; startedAt?: Date }): Promise<string>;
  /** An account the host knows and billing has not seen yet. */
  unprovisioned(plan?: string): Promise<string>;
  /** A run completing at `at` (default now), recorded the way product code records one. */
  spend(account_id: string, credits: number, at?: Date): Promise<void>;
  /** A top-up that landed at `at` (default now). */
  topUp(account_id: string, credits: number, at?: Date): Promise<void>;
  /** Makes the books disagree by `credits`, as a lost write would. */
  corrupt(account_id: string, credits: number): Promise<void>;
  /**
   * Moves the clock the implementation reads to `at`, or back to real time with null. An implementation that
   * renews when the job runs has no use for it; one that renews by the clock needs it wherever a story moves forward.
   */
  setNow(at: Date | null): void;
  /** What the implementation kept of the charges made to an account that came with a description, oldest first. Only for one that keeps them. */
  usageEvents?(account_id: string): Promise<KeptEvent[]>;
  /** Removes what the last test made. */
  cleanup(): Promise<void>;
}

/** A usage event as the contract has it: what was metered, how it was priced, and the credits it took. Money is whole micro-dollars. */
export interface KeptEvent {
  meter: string;
  model: string | null;
  rate_card: string | null;
  price_source: string;
  credits: number;
  vendor_usd_micros: number;
  price_usd_micros: number;
  margin_usd_micros: number;
  quantities: Record<string, number>;
  dimensions: Record<string, string>;
}

/** Behaviour the contract asks for that an implementation is known not to have yet. */
export type Gap =
  /** A request repeated with the same idempotency key is applied once. */
  | "idempotency"
  /** A grant for an account that does not exist rejects, so a payment is retried instead of lost. */
  | "grant-to-unknown-account"
  /** A charge that comes with what the meter worked out leaves an event: what it cost the vendor, what it was priced at, which rates. */
  | "usage-events";

export interface Implementation {
  /** Gaps this implementation declares. The tests for them show as todo, so closing one is a one-line change that makes them run. */
  gaps?: Gap[];
  setup(): Promise<BillingHarness>;
  teardown?(): Promise<void>;
  /** Skips the whole run, for an implementation that needs something the environment lacks. */
  skip?: boolean;
}

const DAY = 24 * 60 * 60 * 1000;
const anchor = new Date("2026-03-01T00:00:00Z");
const plus = (d: Date, days: number) => new Date(d.getTime() + days * DAY);
const daysAgo = (n: number) => new Date(Date.now() - n * DAY);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The Free trial and Studio grants; the first test fails if the catalog moves on from them. */
const PERSONAL = 100;
const STUDIO = 1_000;

async function eventually<T>(read: () => T, done: (value: T) => boolean, ms = 3000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const value = read();
    if (done(value) || Date.now() > end) return value;
    await sleep(25);
  }
}

type EventOf<T extends BillingEvent["type"]> = Extract<BillingEvent, { type: T }>;

export function describeBillingConformance(name: string, impl: Implementation): void {
  describe.skipIf(impl.skip === true)(`billing port conformance: ${name}`, () => {
    let h: BillingHarness;
    let seen: BillingEvent[] = [];
    let unsubscribe = () => {};

    // Setting up against today's wallet waits for its turn on the shared test database, behind the other files that use it.
    beforeAll(async () => {
      h = await impl.setup();
    }, 15 * 60_000);
    afterAll(async () => {
      await impl.teardown?.();
    });
    beforeEach(() => {
      seen = [];
      unsubscribe = onBillingEvent((e) => {
        seen.push(e);
      });
    });
    afterEach(async () => {
      unsubscribe();
      h.setNow(null);
      await h.cleanup();
    });

    const eventsOf = <T extends "balance.exhausted" | "balance.overdrawn" | "balance.drifted" | "rate.limited" | "quota.reached">(type: T, account_id: string): EventOf<T>[] =>
      seen.filter((e): e is EventOf<T> => e.type === type && "account_id" in e && e.account_id === account_id);

    const authorize = (account_id: string, estimate_credits: number) => h.port.authorize({ account_id, estimate_credits });
    const run = (account_id: string, credits: number) =>
      h.port.recordUsage({ kind: "run", account_id, idempotency_key: randomUUID(), credits });
    const topup = (account_id: string, credits: number, idempotency_key: string = randomUUID()) =>
      h.port.grant({ account_id, credits, reason: "topup", idempotency_key });
    const state = (account_id: string) => h.port.state({ account_id });
    const periodStart = (account_id: string) => h.port.periodStart({ account_id });
    /** The exact balance, read through the port: it covers `n` credits and not one more. */
    async function expectBalance(account_id: string, n: number) {
      expect(await authorize(account_id, n), `the balance should cover ${n}`).toEqual({ allowed: true });
      expect(await authorize(account_id, n + 1), `the balance should be exactly ${n}`).toMatchObject({ allowed: false });
    }
    /** A test for behaviour some implementations lack: a todo for those that declare the gap. */
    const unless = (gap: Gap | Gap[], title: string, body: () => Promise<void>) =>
      [gap].flat().some((g) => impl.gaps?.includes(g)) ? it.todo(title) : it(title, body);

    it("relies on the catalog the numbers below were written for", () => {
      expect(tierBySlug("personal")?.monthly_grant_credits).toBe(PERSONAL);
      expect(tierBySlug("studio")?.monthly_grant_credits).toBe(STUDIO);
    });

    describe("authorize", () => {
      it("lets a request through when the balance covers the estimate, exactly or with room to spare", async () => {
        const a = await h.signUp();
        await expectBalance(a, PERSONAL);
        expect(await authorize(a, 1)).toEqual({ allowed: true });
      });

      it("refuses when the balance is short, says why, and reports balance.exhausted", async () => {
        const a = await h.signUp();
        await h.spend(a, 50);
        const r = await authorize(a, 100);
        expect(r).toMatchObject({ allowed: false, reason: "insufficient_credits" });
        if (r.allowed) throw new Error("expected a refusal");
        expect(r.message.length).toBeGreaterThan(0);
        const events = await eventually(() => eventsOf("balance.exhausted", a), (e) => e.length > 0);
        expect(events[0]).toMatchObject({ estimate: 100 });
      });

      it("lets requests through again once credits arrive", async () => {
        const a = await h.signUp();
        await h.spend(a, PERSONAL);
        expect(await authorize(a, 1)).toMatchObject({ allowed: false });
        await topup(a, 50);
        await expectBalance(a, 50);
      });

      it("keeps one account's balance out of another's", async () => {
        const a = await h.signUp();
        const b = await h.signUp();
        await h.spend(a, PERSONAL);
        expect(await authorize(a, 1)).toMatchObject({ allowed: false });
        await expectBalance(b, PERSONAL);
      });
    });

    describe("recordUsage", () => {
      it("takes the credits off the balance", async () => {
        const a = await h.signUp();
        await run(a, 30);
        await expectBalance(a, 70);
      });

      // A usage charge of zero or less is not specified: today it is charged the one-credit minimum.
      it("ignores a run's cost when it is zero, negative or not finite, and a usage charge that is not finite", async () => {
        const a = await h.signUp();
        for (const credits of [0, -5, Number.NaN, Number.POSITIVE_INFINITY]) await run(a, credits);
        for (const credits of [Number.NaN, Number.POSITIVE_INFINITY]) {
          await h.port.recordUsage({ kind: "usage", account_id: a, idempotency_key: randomUUID(), credits, meter_sku: "x" });
        }
        await expectBalance(a, PERSONAL);
      });

      it("rounds a fractional usage charge to a whole credit and never charges less than one", async () => {
        const a = await h.signUp();
        await h.port.recordUsage({ kind: "usage", account_id: a, idempotency_key: randomUUID(), credits: 0.2, meter_sku: "x" });
        await expectBalance(a, 99);
        await h.port.recordUsage({ kind: "usage", account_id: a, idempotency_key: randomUUID(), credits: 2.6, meter_sku: "x" });
        await expectBalance(a, 96);
      });

      it("lets a completed run overdraw the account, which then refuses, and reports balance.overdrawn", async () => {
        const a = await h.signUp();
        await run(a, 80);
        await run(a, 80);
        expect(await state(a)).toMatchObject({ used_credits: 160, pct_used: 100, state: "blocked" });
        expect(await authorize(a, 0)).toMatchObject({ allowed: false });
        const events = await eventually(() => eventsOf("balance.overdrawn", a), (e) => e.length > 0);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ balance_before: 20, cost: 80 });
      });

      it("never loses an update when two charges race: the balance ends at the exact total, below zero", async () => {
        const a = await h.signUp();
        await Promise.all([run(a, 80), run(a, 80)]);
        expect(await state(a)).toMatchObject({ used_credits: 160 });
        await eventually(() => eventsOf("balance.overdrawn", a), (e) => e.length > 0);
        await sleep(150);
        expect(eventsOf("balance.overdrawn", a)).toHaveLength(1);
      });

      unless("idempotency", "applies a run once when its key arrives twice", async () => {
        const a = await h.signUp();
        const usage = { kind: "run" as const, account_id: a, idempotency_key: "run-1", credits: 30 };
        await h.port.recordUsage(usage);
        await h.port.recordUsage(usage);
        await expectBalance(a, 70);
      });

      unless("idempotency", "applies a usage charge once when its key arrives twice", async () => {
        const a = await h.signUp();
        const usage = { kind: "usage" as const, account_id: a, idempotency_key: "kb-1", credits: 30, meter_sku: "kb_ingest_embed" };
        await h.port.recordUsage(usage);
        await h.port.recordUsage(usage);
        await expectBalance(a, 70);
      });

      unless("idempotency", "applies a charge once when its key arrives twice at the same moment", async () => {
        const a = await h.signUp();
        const usage = { kind: "run" as const, account_id: a, idempotency_key: "run-2", credits: 30 };
        await Promise.all([h.port.recordUsage(usage), h.port.recordUsage(usage)]);
        await expectBalance(a, 70);
      });
    });

    describe("usage events", () => {
      const priced = { vendor_usd: 0.0009, cost_usd: 0.001035, price_source: "canonical" as const, rate_card: "claude-sonnet-4-6@2026-04-01" };
      const described = {
        model: "claude-sonnet-4-6", quantities: { input_tokens: 1000, output_tokens: 100 }, meter: priced, dimensions: { workspace_id: "w1", agent_id: "a1" },
      };
      const kept = (account_id: string) => h.usageEvents!(account_id);
      const ofRun = (credits: number) => ({
        meter: "run", model: "claude-sonnet-4-6", rate_card: "claude-sonnet-4-6@2026-04-01", price_source: "canonical", credits, vendor_usd_micros: 900,
        price_usd_micros: 1_035, margin_usd_micros: 135, quantities: { input_tokens: 1000, output_tokens: 100 }, dimensions: { workspace_id: "w1", agent_id: "a1" },
      });

      unless("usage-events", "keeps what the meter worked out with a run: what it cost the vendor, what it was priced at, the margin and which rates", async () => {
        const a = await h.signUp();
        await h.port.recordUsage({ kind: "run", account_id: a, idempotency_key: "run-ev1", credits: 11, detail: described });
        expect(await kept(a)).toEqual([ofRun(11)]);
        await expectBalance(a, 89);
      });

      unless("usage-events", "keeps a usage charge under its sku, with the credits it was charged after rounding", async () => {
        const a = await h.signUp();
        await h.port.recordUsage({
          kind: "usage", account_id: a, idempotency_key: "kb-ev1", credits: 0.2, meter_sku: "kb_search_embed",
          detail: { model: "text-embedding-3-small", quantities: { input_tokens: 20 }, meter: { ...priced, vendor_usd: 0.0000004, cost_usd: 0.00000046, rate_card: "text-embedding-3-small@2026-05-03" }, dimensions: { workspace_id: "w2" } },
        });
        expect(await kept(a)).toEqual([{
          meter: "kb_search_embed", model: "text-embedding-3-small", rate_card: "text-embedding-3-small@2026-05-03", price_source: "canonical", credits: 1,
          vendor_usd_micros: 0, price_usd_micros: 0, margin_usd_micros: 0, quantities: { input_tokens: 20 }, dimensions: { workspace_id: "w2" },
        }]);
        await expectBalance(a, 99);
      });

      unless("usage-events", "keeps the event of a run that overdraws, with the whole of the credits it took", async () => {
        const a = await h.signUp();
        await h.port.recordUsage({ kind: "run", account_id: a, idempotency_key: "run-ev2", credits: 150, detail: described });
        expect(await kept(a)).toEqual([ofRun(150)]);
      });

      unless("usage-events", "keeps the meter's dollars as whole micro-dollars, to the nearest one", async () => {
        const a = await h.signUp();
        await h.port.recordUsage({
          kind: "run", account_id: a, idempotency_key: "run-ev-round", credits: 2,
          detail: { ...described, meter: { ...priced, vendor_usd: 0.0000016, cost_usd: 0.0000014 } },
        });
        expect(await kept(a)).toEqual([expect.objectContaining({ vendor_usd_micros: 2, price_usd_micros: 1, margin_usd_micros: -1 })]);
      });

      unless("usage-events", "keeps a loss as a negative margin, and a fallback price as such", async () => {
        const a = await h.signUp();
        await h.port.recordUsage({ kind: "run", account_id: a, idempotency_key: "run-ev3", credits: 3, detail: { ...described, meter: { ...priced, vendor_usd: 0.002, cost_usd: 0.0015, price_source: "fallback", rate_card: "__fallback__@2025-01-01" } } });
        expect(await kept(a)).toEqual([expect.objectContaining({ vendor_usd_micros: 2_000, price_usd_micros: 1_500, margin_usd_micros: -500, price_source: "fallback", rate_card: "__fallback__@2025-01-01" })]);
      });

      unless("usage-events", "keeps no event for a charge that came without a description, and charges it", async () => {
        const a = await h.signUp();
        await run(a, 10);
        await h.port.recordUsage({ kind: "usage", account_id: a, idempotency_key: "kb-ev2", credits: 5, meter_sku: "kb_search_embed" });
        expect(await kept(a)).toEqual([]);
        await expectBalance(a, 85);
      });

      unless("usage-events", "keeps no event, and still charges, when what the meter worked out is not money", async () => {
        const a = await h.signUp();
        for (const [i, meter] of [{ ...priced, vendor_usd: Number.NaN }, { ...priced, cost_usd: -1 }, { ...priced, price_source: "" as never }].entries()) {
          await h.port.recordUsage({ kind: "run", account_id: a, idempotency_key: `run-bad-${i}`, credits: 10, detail: { ...described, meter } });
        }
        expect(await kept(a)).toEqual([]);
        await expectBalance(a, 70);
      });

      unless(["usage-events", "idempotency"], "keeps one event when a charge's key arrives twice, and when it arrives twice at the same moment", async () => {
        const a = await h.signUp();
        const usage = { kind: "run" as const, account_id: a, idempotency_key: "run-ev4", credits: 11, detail: described };
        await h.port.recordUsage(usage);
        await h.port.recordUsage({ ...usage, detail: { ...described, model: "another" } });
        const racing = { ...usage, idempotency_key: "run-ev5", credits: 5 };
        await Promise.all([h.port.recordUsage(racing), h.port.recordUsage(racing)]);
        expect(await kept(a)).toHaveLength(2);
        expect((await kept(a)).map((e) => e.credits).sort((x, y) => x - y)).toEqual([5, 11]);
        await expectBalance(a, 84);
      });

      unless("usage-events", "keeps each account's events apart", async () => {
        const a = await h.signUp();
        const b = await h.signUp();
        await h.port.recordUsage({ kind: "run", account_id: a, idempotency_key: "run-ev6", credits: 7, detail: described });
        await h.port.recordUsage({ kind: "run", account_id: b, idempotency_key: "run-ev7", credits: 9, detail: { ...described, model: "other" } });
        expect((await kept(a)).map((e) => [e.model, e.credits])).toEqual([["claude-sonnet-4-6", 7]]);
        expect((await kept(b)).map((e) => [e.model, e.credits])).toEqual([["other", 9]]);
      });
    });

    describe("state", () => {
      it("reports ok, warn and blocked at 80% and 100% of the grant used", async () => {
        const a = await h.signUp();
        expect(await state(a)).toMatchObject({
          tier_slug: "personal", monthly_grant_credits: PERSONAL, adjustments_credits: 0, effective_grant_credits: PERSONAL,
          used_credits: 0, pct_used: 0, state: "ok",
        });
        await h.spend(a, 79);
        expect(await state(a)).toMatchObject({ used_credits: 79, pct_used: 79, state: "ok" });
        await h.spend(a, 1);
        expect(await state(a)).toMatchObject({ used_credits: 80, pct_used: 80, state: "warn" });
        await h.spend(a, 20);
        expect(await state(a)).toMatchObject({ used_credits: 100, pct_used: 100, state: "blocked" });
      });

      it("keeps counting used credits past the grant, with the percentage capped at 100", async () => {
        const a = await h.signUp();
        await h.spend(a, 110);
        expect(await state(a)).toMatchObject({ used_credits: 110, pct_used: 100, state: "blocked" });
      });

      it("adds this period's top-ups to the effective grant, and takes refunds off it", async () => {
        const a = await h.signUp();
        await topup(a, 50);
        expect(await state(a)).toMatchObject({ adjustments_credits: 50, effective_grant_credits: 150, used_credits: 0, state: "ok" });
        await h.port.grant({ account_id: a, credits: -40, reason: "refund", idempotency_key: randomUUID() });
        expect(await state(a)).toMatchObject({ adjustments_credits: 10, effective_grant_credits: 110, used_credits: 0 });
      });

      it("reports the account's plan and that plan's grant", async () => {
        const a = await h.signUp({ plan: "studio" });
        expect(await state(a)).toMatchObject({ tier_slug: "studio", monthly_grant_credits: STUDIO, effective_grant_credits: STUDIO, used_credits: 0 });
      });

      // One figure for "what can still be spent", and it is the balance the gate decides on, so every reader agrees with it.
      it("reports what can still be spent as available_credits: the balance the gate decides on", async () => {
        const a = await h.signUp();
        expect(await state(a)).toMatchObject({ available_credits: PERSONAL });
        await h.spend(a, 30);
        expect(await state(a)).toMatchObject({ available_credits: 70 });
        await expectBalance(a, 70);
        await topup(a, 50);
        await h.port.grant({ account_id: a, credits: -40, reason: "refund", idempotency_key: randomUUID() });
        expect(await state(a)).toMatchObject({ available_credits: 80 });
        await expectBalance(a, 80);
      });

      it("reports no credits available, never a negative number, once an account has overdrawn", async () => {
        const a = await h.signUp();
        await h.spend(a, 130);
        expect(await state(a)).toMatchObject({ available_credits: 0, used_credits: 130, state: "blocked" });
      });
    });

    describe("grant", () => {
      it("adds credits to the balance", async () => {
        const a = await h.signUp();
        await h.port.grant({ account_id: a, credits: 250, reason: "topup", idempotency_key: randomUUID(), ref: { source: "stripe", pack_slug: "topup_5" } });
        await expectBalance(a, 350);
      });

      it("takes credits back when negative", async () => {
        const a = await h.signUp();
        await h.port.grant({ account_id: a, credits: -40, reason: "refund", idempotency_key: randomUUID() });
        await expectBalance(a, 60);
      });

      unless("grant-to-unknown-account", "rejects for an account that does not exist, so a payment is retried and not lost", async () => {
        await expect(topup(randomUUID(), 50)).rejects.toThrow();
      });

      unless("idempotency", "adds credits once when the same key arrives twice", async () => {
        const a = await h.signUp();
        await topup(a, 250, "stripe:cs_1");
        await topup(a, 250, "stripe:cs_1");
        await expectBalance(a, 350);
      });
    });

    describe("applyPlan", () => {
      it("changes the plan and its grant without touching the balance", async () => {
        const a = await h.signUp();
        await h.spend(a, 30);
        await expect(h.port.applyPlan({ account_id: a, plan: "studio" })).resolves.toBe(true);
        expect(await state(a)).toMatchObject({ tier_slug: "studio", monthly_grant_credits: STUDIO });
        await expectBalance(a, 70);
      });

      it("with a new cycle, brings the new plan's grant and drops the old unspent one", async () => {
        const a = await h.signUp();
        await h.spend(a, 40);
        await expect(h.port.applyPlan({ account_id: a, plan: "studio", new_cycle: true })).resolves.toBe(true);
        await expectBalance(a, STUDIO);
        expect(Math.abs((await periodStart(a)).getTime() - Date.now())).toBeLessThan(60_000);
      });

      it("with a new cycle, carries what was bought, and treats the plan grant as spent first", async () => {
        // Grant 100, nothing spent, 60 bought: 160 becomes 1,060.
        const kept = await h.signUp({ startedAt: daysAgo(10) });
        await h.topUp(kept, 60, daysAgo(5));
        await h.port.applyPlan({ account_id: kept, plan: "studio", new_cycle: true });
        await expectBalance(kept, STUDIO + 60);
        // Grant 100, 60 bought, then 130 spent: the grant goes first, so 30 of what was bought is left, and carries.
        const eaten = await h.signUp({ startedAt: daysAgo(10) });
        await h.topUp(eaten, 60, daysAgo(8));
        await h.spend(eaten, 130, daysAgo(7));
        await expectBalance(eaten, 30);
        await h.port.applyPlan({ account_id: eaten, plan: "studio", new_cycle: true });
        await expectBalance(eaten, STUDIO + 30);
      });

      unless("idempotency", "starts a purchase's cycle once when its key arrives twice", async () => {
        const a = await h.signUp();
        const purchase = { account_id: a, plan: "studio", new_cycle: true, idempotency_key: "stripe:evt_1" };
        await expect(h.port.applyPlan(purchase)).resolves.toBe(true);
        await h.spend(a, 300);
        await expect(h.port.applyPlan(purchase)).resolves.toBe(true);
        await expectBalance(a, STUDIO - 300);
      });

      it("refuses a plan it does not know, and changes nothing", async () => {
        const startedAt = daysAgo(10);
        const a = await h.signUp({ startedAt });
        await h.spend(a, 40);
        await expect(h.port.applyPlan({ account_id: a, plan: "nonsense", new_cycle: true })).resolves.toBe(false);
        expect(await state(a)).toMatchObject({ tier_slug: "personal", monthly_grant_credits: PERSONAL });
        expect(await periodStart(a)).toEqual(startedAt);
        await expectBalance(a, 60);
      });
    });

    describe("ensureAccount", () => {
      it("gives an account billing has not seen the grant of its plan", async () => {
        const a = await h.unprovisioned("studio");
        await h.port.ensureAccount({ account_id: a, plan: "studio" });
        await expectBalance(a, STUDIO);
      });

      it("treats a plan it does not know as the Free trial", async () => {
        const a = await h.unprovisioned();
        await h.port.ensureAccount({ account_id: a, plan: "nonsense" });
        await expectBalance(a, PERSONAL);
      });

      it("leaves an account that already has a balance alone", async () => {
        const a = await h.signUp();
        await h.spend(a, 60);
        await h.port.ensureAccount({ account_id: a, plan: "personal" });
        await expectBalance(a, 40);
      });

      it("gives the grant once when it is asked twice at the same moment", async () => {
        const a = await h.unprovisioned();
        await Promise.all([h.port.ensureAccount({ account_id: a, plan: "personal" }), h.port.ensureAccount({ account_id: a, plan: "personal" })]);
        await expectBalance(a, PERSONAL);
      });
    });

    describe("parity and periodStart", () => {
      it("find the books in agreement after ordinary activity", async () => {
        const a = await h.signUp();
        await h.spend(a, 30);
        await topup(a, 50);
        await h.spend(a, 10);
        expect(await h.port.parity({ account_id: a })).toMatchObject({ delta: 0, drift: false });
      });

      it("find drift when the books disagree", async () => {
        const a = await h.signUp();
        await h.spend(a, 30);
        await h.corrupt(a, 5);
        const p = await h.port.parity({ account_id: a });
        expect(p.drift).toBe(true);
        expect(Math.abs(p.delta)).toBe(5);
      });

      it("report where the account's current cycle began", async () => {
        const a = await h.signUp({ startedAt: anchor });
        h.setNow(plus(anchor, 1));
        expect(await periodStart(a)).toEqual(anchor);
      });
    });

    describe("renewGrants", () => {
      /** Grant 100 from day 0, `spent` on day 5, and the clock on day 6; day 30 is the boundary. */
      async function renewed(spent = 75) {
        const a = await h.signUp({ startedAt: anchor });
        await h.spend(a, spent, plus(anchor, 5));
        h.setNow(plus(anchor, 6));
        return a;
      }
      /** The clock moves to day `n` and the job runs as of then. */
      const jobOnDay = (n: number) => {
        h.setNow(plus(anchor, n));
        return h.jobs.renewGrants(plus(anchor, n));
      };

      it("renews an account whose cycle has run out to the full grant, and stamps the cycle's start, not now", async () => {
        const a = await renewed();
        await expectBalance(a, 25);
        const summary = await jobOnDay(31);
        expect(summary.errored).toBe(0);
        expect(summary.reset).toBeGreaterThanOrEqual(1);
        await expectBalance(a, PERSONAL);
        expect(await periodStart(a)).toEqual(plus(anchor, 30));
      });

      it("leaves a cycle that has not run out alone", async () => {
        const a = await renewed();
        await jobOnDay(29);
        await expectBalance(a, 25);
        expect(await periodStart(a)).toEqual(anchor);
      });

      it("does not renew again within the cycle it just started", async () => {
        const a = await renewed();
        await jobOnDay(31);
        await jobOnDay(31);
        await expectBalance(a, PERSONAL);
        expect(await periodStart(a)).toEqual(plus(anchor, 30));
      });

      it("grants once when two workers renew the same cycle at the same moment", async () => {
        const a = await renewed(40);
        const day31 = plus(anchor, 31);
        h.setNow(day31);
        await Promise.all([h.jobs.renewGrants(day31), h.jobs.renewGrants(day31)]);
        await expectBalance(a, PERSONAL);
      });

      it("carries credits bought during the cycle, with the plan grant treated as spent first", async () => {
        // Grant 100, 500 bought, 40 spent: the 60 left of the grant is not carried, the 500 is, whichever came first.
        const spentFirst = await h.signUp({ startedAt: anchor });
        await h.spend(spentFirst, 40, plus(anchor, 5));
        await h.topUp(spentFirst, 500, plus(anchor, 10));
        const boughtFirst = await h.signUp({ startedAt: anchor });
        await h.topUp(boughtFirst, 500, plus(anchor, 3));
        await h.spend(boughtFirst, 40, plus(anchor, 5));
        // Grant 100, 500 bought, 130 spent: the grant goes first, so 470 is left and all of it was bought.
        const eaten = await h.signUp({ startedAt: anchor });
        await h.topUp(eaten, 500, plus(anchor, 3));
        await h.spend(eaten, 130, plus(anchor, 5));
        h.setNow(plus(anchor, 11));
        for (const [account, balance] of [[spentFirst, 560], [boughtFirst, 560], [eaten, 470]] as const) await expectBalance(account, balance);
        await jobOnDay(30.04);
        await expectBalance(spentFirst, PERSONAL + 500);
        await expectBalance(boughtFirst, PERSONAL + 500);
        await expectBalance(eaten, PERSONAL + 470);
      });

      // What a cycle's grant and the credits used show is not what can be spent once credits are carried in; the balance is.
      it("counts what was carried into the new cycle as available, which the cycle's grant and its use do not show", async () => {
        // Grant 100, 500 bought, nothing spent: all 500 carry, so 600 can be spent, while the cycle's grant is 100 and nothing is used.
        const a = await h.signUp({ startedAt: anchor });
        await h.topUp(a, 500, plus(anchor, 3));
        await jobOnDay(30.04);
        expect(await state(a)).toMatchObject({ available_credits: PERSONAL + 500, effective_grant_credits: PERSONAL, used_credits: 0 });
        await expectBalance(a, PERSONAL + 500);
        await h.spend(a, 40, plus(anchor, 30.5));
        h.setNow(plus(anchor, 31));
        expect(await state(a)).toMatchObject({ available_credits: PERSONAL + 500 - 40 });
        await expectBalance(a, PERSONAL + 500 - 40);
      });

      // Credits taken back (a refund, a clawback) come off what was bought before the plan grant, which is gone at the
      // boundary anyway: a pack that was refunded must not carry.
      it("takes credits back out of what was bought first, so a refunded pack does not carry", async () => {
        // Grant 100, 60 bought and then refunded, nothing spent: nothing bought is left.
        const refunded = await h.signUp({ startedAt: anchor });
        await h.topUp(refunded, 60, plus(anchor, 3));
        await h.topUp(refunded, -60, plus(anchor, 5));
        // Grant 100, 500 bought, 40 spent, 200 taken back: 60 of the grant is left, and 300 of what was bought.
        const partly = await h.signUp({ startedAt: anchor });
        await h.topUp(partly, 500, plus(anchor, 3));
        await h.spend(partly, 40, plus(anchor, 5));
        await h.topUp(partly, -200, plus(anchor, 6));
        // Grant 100, 60 bought, 100 taken back: the 60 bought go first and the rest comes off the grant.
        const over = await h.signUp({ startedAt: anchor });
        await h.topUp(over, 60, plus(anchor, 3));
        await h.topUp(over, -100, plus(anchor, 5));
        h.setNow(plus(anchor, 11));
        await expectBalance(refunded, 100);
        await expectBalance(partly, 360);
        await expectBalance(over, 60);
        await jobOnDay(30.04);
        await expectBalance(refunded, PERSONAL);
        await expectBalance(partly, PERSONAL + 300);
        await expectBalance(over, PERSONAL);
      });

      // What the balance shows between the boundary and the job is not pinned: the wallet still counts the old
      // grant until its job runs, and a ledger that renews by the clock already has the new one.
      it("when the job runs late, counts what happened since the boundary in the new cycle", async () => {
        const a = await h.signUp({ startedAt: anchor });
        await h.spend(a, 40, plus(anchor, 5));
        await h.topUp(a, 500, plus(anchor, 10));
        await h.spend(a, 7, plus(anchor, 31));
        await h.topUp(a, 10, plus(anchor, 31.5));
        await jobOnDay(32);
        await expectBalance(a, PERSONAL + 500 + 10 - 7);
        expect(await periodStart(a)).toEqual(plus(anchor, 30));
      });

      // Policy, today's: an overdraft is forgiven when the cycle renews. A product that carries debt flips this one.
      it("starts an account that overdrew the cycle with its full grant", async () => {
        const a = await h.signUp({ startedAt: anchor });
        await h.spend(a, 150, plus(anchor, 5));
        h.setNow(plus(anchor, 6));
        expect(await authorize(a, 0)).toMatchObject({ allowed: false });
        await jobOnDay(31);
        await expectBalance(a, PERSONAL);
      });

      it("renews the accounts that are due and only those", async () => {
        const due = await renewed();
        const midCycle = await h.signUp({ startedAt: plus(anchor, 25) });
        await h.spend(midCycle, 10, plus(anchor, 26));
        await jobOnDay(31);
        await expectBalance(due, PERSONAL);
        await expectBalance(midCycle, 90);
      });
    });

    describe("reconcile", () => {
      it("flags an account whose books disagree, reports balance.drifted for it, and leaves the others alone", async () => {
        const drifted = await h.signUp();
        const fine = await h.signUp();
        await h.spend(drifted, 30);
        await h.spend(fine, 30);
        await h.corrupt(drifted, 5);
        const summary = await h.jobs.reconcile();
        expect(summary.errored).toBe(0);
        expect(summary.drifts.find((d) => d.account_id === drifted)).toBeDefined();
        expect(summary.drifts.some((d) => d.account_id === fine)).toBe(false);
        const events = await eventually(() => eventsOf("balance.drifted", drifted), (e) => e.length > 0);
        expect(events).toHaveLength(1);
        expect(eventsOf("balance.drifted", fine)).toHaveLength(0);
      });
    });

    describe("acquireRate", () => {
      const limits = () => tierBySlug("personal")!.rate_limits;

      it("refuses beyond the plan's concurrent runs, reports rate.limited, and frees a slot on release", async () => {
        const a = await h.signUp();
        const limit = limits().concurrent_runs;
        const releases: Array<() => void> = [];
        for (let i = 0; i < limit; i++) {
          const r = await h.port.acquireRate({ account_id: a, dimension: "concurrent_runs" });
          expect(r.allowed).toBe(true);
          if (r.allowed) releases.push(r.release);
        }
        expect(await h.port.acquireRate({ account_id: a, dimension: "concurrent_runs" })).toMatchObject({ allowed: false, reason: "rate_limited" });
        const events = await eventually(() => eventsOf("rate.limited", a), (e) => e.length > 0);
        expect(events[0]).toMatchObject({ dimension: "concurrent_runs", limit });
        releases[0]!();
        releases[0]!();
        expect((await h.port.acquireRate({ account_id: a, dimension: "concurrent_runs" })).allowed).toBe(true);
        expect((await h.port.acquireRate({ account_id: a, dimension: "concurrent_runs" })).allowed).toBe(false);
      });

      it("counts a report-only use apart from the real ones, and sends no event when it is over", async () => {
        const a = await h.signUp();
        const take = (report_only?: boolean) => h.port.acquireRate({ account_id: a, dimension: "concurrent_runs", report_only });
        for (let i = 0; i < limits().concurrent_runs; i++) expect((await take(true)).allowed).toBe(true);
        expect(await take(true)).toMatchObject({ allowed: false, reason: "rate_limited" });
        expect((await take()).allowed).toBe(true);
        // An event from the refusal above would have arrived by now, ahead of this one.
        for (let i = 1; i < limits().concurrent_runs; i++) await take();
        expect((await take()).allowed).toBe(false);
        expect(await eventually(() => eventsOf("rate.limited", a), (e) => e.length > 0)).toHaveLength(1);
      });

      it("refuses beyond the plan's runs per minute, and counts each account on its own", async () => {
        const a = await h.signUp();
        const b = await h.signUp();
        const limit = limits().runs_per_minute;
        for (let i = 0; i < limit; i++) expect((await h.port.acquireRate({ account_id: a, dimension: "runs_per_minute" })).allowed).toBe(true);
        expect(await h.port.acquireRate({ account_id: a, dimension: "runs_per_minute" })).toMatchObject({ allowed: false, reason: "rate_limited" });
        expect((await h.port.acquireRate({ account_id: b, dimension: "runs_per_minute" })).allowed).toBe(true);
      });
    });

    // The caller counts what it has and billing knows the plan, so a cap is judged without billing holding the things it caps.
    describe("quota", () => {
      const personal = () => tierBySlug("personal")!;
      const studio = () => tierBySlug("studio")!;
      const quota = (account_id: string, name: string, used: number, adding?: number) =>
        h.port.quota({ account_id, name, used, ...(adding === undefined ? {} : { adding }) });

      it("allows what is under the plan's cap and refuses at it, saying which plan, how many it allows and what lifts it", async () => {
        const a = await h.signUp();
        const cap = personal().hard_caps.max_agents;
        expect(await quota(a, "max_agents", cap - 1)).toEqual({ allowed: true });
        const refused = await quota(a, "max_agents", cap);
        expect(refused).toMatchObject({ allowed: false, reason: "quota_reached", limit: cap });
        if (refused.allowed) return;
        expect(refused.message).toContain("Free trial");
        expect(refused.message).toContain(`${cap} agents`);
        expect(refused.message).toContain(`Upgrade to Studio for ${studio().hard_caps.max_agents}`);
      });

      it("reports quota.reached with the cap, the count and the next plan that lifts it", async () => {
        const a = await h.signUp();
        const cap = personal().hard_caps.max_flows;
        await quota(a, "max_flows", cap);
        const events = await eventually(() => eventsOf("quota.reached", a), (e) => e.length > 0);
        expect(events).toHaveLength(1);
        expect(events[0]).toMatchObject({ resource: "flows", plan_label: "Free trial", count: cap, cap });
        expect(events[0]!.upgrade_hint).toContain("Upgrade to Studio");
        await quota(a, "max_flows", cap - 1);
        await sleep(100);
        expect(eventsOf("quota.reached", a)).toHaveLength(1);
      });

      it("counts what the caller is about to add, and with nothing to add asks only whether the account is already over", async () => {
        const a = await h.signUp();
        const cap = personal().hard_caps.max_agents;
        expect((await quota(a, "max_agents", cap - 2, 2)).allowed).toBe(true);
        expect(await quota(a, "max_agents", cap - 2, 3)).toMatchObject({ allowed: false, reason: "quota_reached" });
        expect((await quota(a, "max_agents", cap, 0)).allowed).toBe(true);
        expect((await quota(a, "max_agents", cap + 1, 0)).allowed).toBe(false);
      });

      it("takes the cap from the account's plan as it is now", async () => {
        const a = await h.signUp();
        const free = personal().hard_caps.max_agents;
        const paid = studio().hard_caps.max_agents;
        expect((await quota(a, "max_agents", free)).allowed).toBe(false);
        expect(await h.port.applyPlan({ account_id: a, plan: "studio" })).toBe(true);
        expect((await quota(a, "max_agents", free)).allowed).toBe(true);
        expect(await quota(a, "max_agents", paid)).toMatchObject({ allowed: false, limit: paid });
      });

      it("never refuses on a plan with no limit", async () => {
        const a = await h.signUp({ plan: "business" });
        expect(tierBySlug("business")!.hard_caps.max_agents).toBeLessThan(0);
        expect(await quota(a, "max_agents", 1_000_000)).toEqual({ allowed: true });
        await sleep(100);
        expect(eventsOf("quota.reached", a)).toHaveLength(0);
      });

      it("does not limit what the plan does not list", async () => {
        const a = await h.signUp();
        expect(await quota(a, "max_widgets", 1_000_000)).toEqual({ allowed: true });
      });

      it("judges a ceiling per minute as a rate: past it only when what was used is over the number, and reports rate.limited", async () => {
        const a = await h.signUp();
        const tokens = personal().rate_limits.tokens_per_minute;
        const dollars = personal().rate_limits.vendor_usd_per_minute;
        expect((await quota(a, "tokens_per_minute", tokens, 0)).allowed).toBe(true);
        expect((await quota(a, "vendor_usd_per_minute", dollars, 0)).allowed).toBe(true);
        expect(await quota(a, "tokens_per_minute", tokens + 1, 0)).toMatchObject({ allowed: false, reason: "rate_limited", limit: tokens });
        expect((await quota(a, "vendor_usd_per_minute", dollars + 0.01, 0)).allowed).toBe(false);
        const events = await eventually(() => eventsOf("rate.limited", a), (e) => e.length > 1);
        expect(events[0]).toMatchObject({ dimension: "tokens_per_minute", plan_label: "Free trial", limit: tokens, load: tokens + 1, weight: 0 });
        expect(events[1]).toMatchObject({ dimension: "vendor_usd_per_minute" });
      });
    });
  });
}
