/**
 * Plans and cycles on a real Postgres: the cycle turning over on its own, what carries across it, what a
 * purchase and a plan change do. Times are explicit; the scenarios are the ones the billing port's
 * conformance suite pins for today's wallet. Skipped unless TEST_DATABASE_URL names a `*_test` database.
 */
import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { IdempotencyConflict, InvalidInput, balanceOf, draw, expireDue, grant, openAccount, reconcile } from "./ledger.js";
import { parity, periodStart, renew, setPlan, walletView } from "./plans.js";
import { connectLedgerTestDb, dbTestsEnabled, disconnectLedgerTestDb } from "./test-ledger-db.js";

const DAY = 24 * 60 * 60 * 1000;
const t0 = new Date("2026-03-01T00:00:00Z");
const plus = (d: Date, days: number) => new Date(d.getTime() + days * DAY);

describe.skipIf(!dbTestsEnabled)("plans and cycles on a real database", () => {
  let db: postgres.Sql;

  beforeAll(async () => {
    db = await connectLedgerTestDb();
  }, 60_000);

  afterAll(disconnectLedgerTestDb);

  /** An account whose first cycle began at `startedAt` on a plan granting `credits` a cycle. */
  const onPlan = async (credits = 100, startedAt = t0, name = "personal") =>
    (await openAccount(db, { product: "test", external_id: randomUUID(), plan: { name, credits, started_at: startedAt } })).id;
  const spend = (account_id: string, credits: number, now: Date, key: string = randomUUID()) =>
    draw(db, { account_id, key, credits, kind: "usage", now });
  const bought = (account_id: string, credits: number, now: Date, key: string = randomUUID()) =>
    grant(db, { account_id, key, source: "topup", credits, now });
  const balanceAt = async (account_id: string, now: Date) => (await balanceOf(db, account_id, now)).balance;
  const planLots = (account_id: string) =>
    db<{ period_start: Date; remaining: string; expires_at: Date; voided_at: Date | null }[]>`
      select period_start, remaining, expires_at, voided_at from ledger_grants
       where account_id = ${account_id} and source = 'plan' order by effective_at, created_at`;

  describe("starting a plan", () => {
    it("gives the first cycle's grant at its start, and reports the plan", async () => {
      const a = await onPlan();
      expect(await walletView(db, a, t0)).toEqual({ plan: "personal", grant: 100, period_start: t0, adjustments: 0, effective_grant: 100, used: 0, balance: 100 });
      expect(await planLots(a)).toEqual([expect.objectContaining({ period_start: t0, expires_at: plus(t0, 30), remaining: "100" })]);
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("does nothing when asked again, even at the same moment", async () => {
      const external_id = randomUUID();
      const open = () => openAccount(db, { product: "test", external_id, plan: { name: "personal", credits: 100, started_at: t0 } });
      await Promise.all([open(), open()]);
      const { id } = await open();
      expect(await planLots(id)).toHaveLength(1);
      expect(await balanceAt(id, t0)).toBe(100);
    });

    it("leaves an account opened without a plan with no grant, to be started later", async () => {
      const { id } = await openAccount(db, { product: "test", external_id: randomUUID() });
      expect(await walletView(db, id, t0)).toMatchObject({ plan: null, grant: 0, balance: 0 });
      expect(await renew(db, { now: plus(t0, 99), account_id: id })).toEqual({ examined: 0, renewed: 0, failed: [] });
      await expect(setPlan(db, { account_id: id, key: "switch", plan: "studio", credits: 1000, now: t0 })).rejects.toBeInstanceOf(InvalidInput);
      await setPlan(db, { account_id: id, key: "start", plan: "studio", credits: 1000, new_cycle: true, now: t0 });
      expect(await walletView(db, id, t0)).toMatchObject({ plan: "studio", grant: 1000, balance: 1000 });
    });
  });

  describe("the cycle turning over", () => {
    it("keeps the balance within a cycle, and the job leaves it alone", async () => {
      const a = await onPlan();
      await spend(a, 75, plus(t0, 5));
      expect(await walletView(db, a, plus(t0, 10))).toMatchObject({ balance: 25, used: 75, period_start: t0 });
      expect(await renew(db, { now: plus(t0, 29), account_id: a })).toEqual({ examined: 0, renewed: 0, failed: [] });
      expect(await balanceAt(a, plus(t0, 29))).toBe(25);
    });

    it("begins the next cycle at the boundary on its own: the unspent grant is gone and the new one is there", async () => {
      const a = await onPlan();
      await spend(a, 75, plus(t0, 5));
      expect(await walletView(db, a, plus(t0, 31))).toMatchObject({ balance: 100, used: 0, period_start: plus(t0, 30) });
      expect(await planLots(a)).toHaveLength(2);
      expect(await periodStart(db, a, plus(t0, 10))).toEqual(t0);
      expect(await renew(db, { now: plus(t0, 31), account_id: a })).toEqual({ examined: 0, renewed: 0, failed: [] });
      expect(await expireDue(db, { now: plus(t0, 31), account_id: a })).toEqual({ grants: 1, credits: 25 });
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("turns the cycle of a plan that grants nothing, without making a grant", async () => {
      const a = await onPlan(0);
      expect(await planLots(a)).toHaveLength(0);
      expect(await walletView(db, a, t0)).toMatchObject({ plan: "personal", grant: 0, period_start: t0, balance: 0 });
      expect(await renew(db, { now: plus(t0, 31), account_id: a })).toEqual({ examined: 1, renewed: 1, failed: [] });
      expect(await periodStart(db, a, plus(t0, 31))).toEqual(plus(t0, 30));
      expect(await planLots(a)).toHaveLength(0);
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("lets the job renew an account nobody touched, once, from any number of workers", async () => {
      const a = await onPlan();
      const runs = await Promise.all([renew(db, { now: plus(t0, 31), account_id: a }), renew(db, { now: plus(t0, 31), account_id: a })]);
      expect(runs.reduce((n, r) => n + r.renewed, 0)).toBe(1);
      expect(await planLots(a)).toHaveLength(2);
      expect(await balanceAt(a, plus(t0, 31))).toBe(100);
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("starts only the latest cycle when the job is more than a cycle late", async () => {
      const a = await onPlan();
      expect(await renew(db, { now: plus(t0, 75), account_id: a })).toEqual({ examined: 1, renewed: 1, failed: [] });
      expect((await planLots(a)).map((l) => l.period_start)).toEqual([t0, plus(t0, 60)]);
      expect(await periodStart(db, a, plus(t0, 75))).toEqual(plus(t0, 60));
      expect(await balanceAt(a, plus(t0, 75))).toBe(100);
    });

    it("is renewed by a write at the boundary, and the job racing it renews once", async () => {
      const a = await onPlan();
      const [d] = await Promise.all([spend(a, 30, plus(t0, 31)), renew(db, { now: plus(t0, 31), account_id: a })]);
      expect(d).toMatchObject({ shortfall: 0, balance_after: 70 });
      expect(await planLots(a)).toHaveLength(2);
      expect(await balanceAt(a, plus(t0, 31))).toBe(70);
      expect(await reconcile(db, a)).toEqual([]);
    });
  });

  describe("what carries across it", () => {
    it("carries what was bought and spends the plan grant first, whichever came first", async () => {
      // Grant 100, 500 bought, 40 spent: the 60 left of the grant is not carried, the 500 is.
      const spentFirst = await onPlan();
      await spend(spentFirst, 40, plus(t0, 5));
      await bought(spentFirst, 500, plus(t0, 10));
      const boughtFirst = await onPlan();
      await bought(boughtFirst, 500, plus(t0, 3));
      await spend(boughtFirst, 40, plus(t0, 5));
      // Grant 100, 500 bought, 130 spent: the grant goes first, so 470 is left and all of it was bought.
      const eaten = await onPlan();
      await bought(eaten, 500, plus(t0, 3));
      await spend(eaten, 130, plus(t0, 5));
      expect(await Promise.all([spentFirst, boughtFirst, eaten].map((a) => balanceAt(a, plus(t0, 10))))).toEqual([560, 560, 470]);
      expect(await Promise.all([spentFirst, boughtFirst, eaten].map((a) => balanceAt(a, plus(t0, 30.04))))).toEqual([600, 600, 570]);
    });

    it("counts what happens after the boundary in the new cycle, even when nothing renewed it first", async () => {
      const a = await onPlan();
      await spend(a, 40, plus(t0, 5));
      await bought(a, 500, plus(t0, 10));
      await spend(a, 7, plus(t0, 31));
      await bought(a, 10, plus(t0, 31.5));
      expect(await balanceAt(a, plus(t0, 32))).toBe(100 + 500 + 10 - 7);
      expect(await periodStart(db, a, plus(t0, 32))).toEqual(plus(t0, 30));
      // The 7 came off the new grant and not off what was bought.
      const { grants } = await balanceOf(db, a, plus(t0, 32));
      expect(grants.map((g) => [g.source, g.remaining])).toEqual([["plan", 93], ["topup", 500], ["topup", 10]]);
    });

    it("forgives an overdraft when the cycle renews, and only what was owed then", async () => {
      const a = await onPlan();
      expect((await spend(a, 150, plus(t0, 5))).shortfall).toBe(50);
      expect(await balanceAt(a, plus(t0, 10))).toBe(-50);
      expect(await balanceAt(a, plus(t0, 31))).toBe(100);
      expect(await spend(a, 130, plus(t0, 32))).toMatchObject({ shortfall: 30, balance_after: -30 });
      expect(await balanceAt(a, plus(t0, 33))).toBe(-30);
      expect(await balanceAt(a, plus(t0, 61))).toBe(100);
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("draws usage that arrives late for a cycle from what is left of that cycle's grant", async () => {
      const a = await onPlan();
      await spend(a, 40, plus(t0, 5));
      await walletView(db, a, plus(t0, 31));
      const late = await spend(a, 10, plus(t0, 29));
      expect(late.allocations).toEqual([expect.objectContaining({ source: "plan", credits: 10 })]);
      expect(await balanceAt(a, plus(t0, 31))).toBe(100);
      expect(await expireDue(db, { now: plus(t0, 31), account_id: a })).toEqual({ grants: 1, credits: 50 });
    });
  });

  describe("plan changes", () => {
    it("starts a cycle now on a purchase: the plan and its grant change, and what was bought carries", async () => {
      const a = await onPlan();
      await bought(a, 60, plus(t0, 3));
      await spend(a, 130, plus(t0, 5));
      expect(await balanceAt(a, plus(t0, 6))).toBe(30);
      const r = await setPlan(db, { account_id: a, key: "buy-1", plan: "studio", credits: 1000, new_cycle: true, now: plus(t0, 10) });
      expect(r).toMatchObject({ plan: "studio", credits: 1000, forgiven: 0, voided: 0, duplicate: false });
      expect(await walletView(db, a, plus(t0, 10))).toMatchObject({ plan: "studio", grant: 1000, period_start: plus(t0, 10), balance: 1030 });
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("drops what was left of the old grant on a purchase", async () => {
      const a = await onPlan();
      await spend(a, 40, plus(t0, 5));
      await setPlan(db, { account_id: a, key: "buy-1", plan: "studio", credits: 1000, new_cycle: true, now: plus(t0, 10) });
      expect(await balanceAt(a, plus(t0, 10))).toBe(1000);
      expect(await expireDue(db, { now: plus(t0, 10), account_id: a })).toEqual({ grants: 1, credits: 60 });
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("forgives what was owed on a purchase", async () => {
      const a = await onPlan();
      await spend(a, 150, plus(t0, 5));
      const r = await setPlan(db, { account_id: a, key: "buy-1", plan: "studio", credits: 1000, new_cycle: true, now: plus(t0, 10) });
      expect(r.forgiven).toBe(50);
      expect(await balanceAt(a, plus(t0, 10))).toBe(1000);
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("cancels a grant that has only just begun when a purchase lands at that very moment", async () => {
      const a = await onPlan();
      const r = await setPlan(db, { account_id: a, key: "buy-1", plan: "studio", credits: 1000, new_cycle: true, now: t0 });
      expect(r.voided).toBe(100);
      const lots = await planLots(a);
      expect(lots).toHaveLength(2);
      expect(lots.filter((l) => l.voided_at === null)).toHaveLength(1);
      expect(await balanceAt(a, t0)).toBe(1000);
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("changes the plan and the next grant without a new cycle, and nothing else", async () => {
      const a = await onPlan();
      await spend(a, 30, plus(t0, 5));
      await setPlan(db, { account_id: a, key: "switch-1", plan: "studio", credits: 1000, now: plus(t0, 6) });
      expect(await walletView(db, a, plus(t0, 7))).toMatchObject({ plan: "studio", grant: 1000, period_start: t0, balance: 70 });
      expect(await balanceAt(a, plus(t0, 31))).toBe(1000);
    });

    it("answers a repeated key with the first result, and refuses the same key for another plan", async () => {
      const a = await onPlan();
      const first = await setPlan(db, { account_id: a, key: "buy-1", plan: "studio", credits: 1000, new_cycle: true, now: plus(t0, 10) });
      const again = await setPlan(db, { account_id: a, key: "buy-1", plan: "studio", credits: 1000, new_cycle: true, now: plus(t0, 12) });
      expect(again).toMatchObject({ duplicate: true, operation_id: first.operation_id, grant_id: first.grant_id });
      await expect(setPlan(db, { account_id: a, key: "buy-1", plan: "standard", credits: 5000, new_cycle: true, now: plus(t0, 12) })).rejects.toBeInstanceOf(IdempotencyConflict);
      expect(await planLots(a)).toHaveLength(2);
    });
  });

  describe("the wallet as a customer sees it", () => {
    it("counts this cycle's top-ups and refunds in the effective grant, and not last cycle's", async () => {
      const a = await onPlan();
      await bought(a, 50, plus(t0, 5));
      await draw(db, { account_id: a, key: "clawback", credits: 40, kind: "adjustment", now: plus(t0, 6) });
      expect(await walletView(db, a, plus(t0, 7))).toMatchObject({ adjustments: 10, effective_grant: 110, balance: 110, used: 0 });
      // The clawback came off the 50 bought, so 10 of them carry.
      expect(await walletView(db, a, plus(t0, 31))).toMatchObject({ adjustments: 0, effective_grant: 100, balance: 110, used: 0, period_start: plus(t0, 30) });
    });
  });

  describe("the books", () => {
    it("agree after cycles, a purchase, a plan change, overdraft and expiry", async () => {
      const a = await onPlan();
      await spend(a, 150, plus(t0, 5));
      await bought(a, 200, plus(t0, 6));
      await spend(a, 30, plus(t0, 31));
      await setPlan(db, { account_id: a, key: "switch", plan: "studio", credits: 1000, now: plus(t0, 32) });
      await setPlan(db, { account_id: a, key: "buy", plan: "studio", credits: 1000, new_cycle: true, now: plus(t0, 40) });
      await renew(db, { now: plus(t0, 75), account_id: a });
      await expireDue(db, { now: plus(t0, 80), account_id: a });
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("report a renewal whose entries do not match what it recorded", async () => {
      const a = await onPlan();
      await walletView(db, a, plus(t0, 31));
      await db`update ledger_operations set net = 1 where account_id = ${a} and kind = 'cycle'`;
      expect(await reconcile(db, a)).toEqual([expect.objectContaining({ kind: "operation_net_mismatch" })]);
    });
  });

  describe("the renewal job", () => {
    it("renews only the product it is asked about", async () => {
      const external_id = randomUUID();
      const mine = (await openAccount(db, { product: "job-mine", external_id, plan: { name: "personal", credits: 100, started_at: t0 } })).id;
      const theirs = (await openAccount(db, { product: "job-theirs", external_id, plan: { name: "personal", credits: 100, started_at: t0 } })).id;
      expect(await renew(db, { now: plus(t0, 31), product: "job-mine" })).toEqual({ examined: 1, renewed: 1, failed: [] });
      expect((await planLots(mine)).length).toBe(2);
      expect((await planLots(theirs)).length).toBe(1);
    });

    it("goes on past an account whose renewal fails, says which, and leaves that account as it was", async () => {
      const product = "job-failing";
      const broken = (await openAccount(db, { product, external_id: randomUUID(), plan: { name: "personal", credits: 100, started_at: t0 } })).id;
      const fine = (await openAccount(db, { product, external_id: randomUUID(), plan: { name: "personal", credits: 100, started_at: t0 } })).id;
      // A plan grant for the coming cycle already exists, so a second one for it cannot be made.
      await grant(db, { account_id: broken, key: "early", source: "plan", credits: 5, period_start: plus(t0, 30), effective_at: plus(t0, 30), expires_at: plus(t0, 60), now: t0 });
      const r = await renew(db, { now: plus(t0, 31), product });
      expect(r).toMatchObject({ examined: 2, renewed: 1 });
      expect(r.failed).toEqual([expect.objectContaining({ account_id: broken, message: expect.any(String) })]);
      expect((await planLots(fine)).length).toBe(2);
      expect(await db`select 1 from ledger_operations where account_id = ${broken} and kind = 'cycle'`).toHaveLength(0);
      expect(await reconcile(db, broken)).toEqual([]);
    });
  });

  describe("parity", () => {
    it("finds nothing wrong after ordinary activity, and reports the cycle's figures", async () => {
      const a = await onPlan();
      await spend(a, 30, plus(t0, 1));
      await bought(a, 50, plus(t0, 2));
      await spend(a, 10, plus(t0, 3));
      expect(await parity(db, a, plus(t0, 4))).toEqual({ stored: 110, replayed: 110, grant: 100, adjustments: 50, used: 40, violations: [] });
    });

    it("counts only this cycle's usage", async () => {
      const a = await onPlan();
      await spend(a, 30, plus(t0, 1));
      await spend(a, 5, plus(t0, 31));
      expect(await parity(db, a, plus(t0, 32))).toMatchObject({ used: 5, stored: 95, replayed: 95, violations: [] });
    });

    it("sees a lost write on a grant in the balance, with its size", async () => {
      const a = await onPlan();
      await spend(a, 30, plus(t0, 1));
      await db`update ledger_grants set remaining = remaining + 5 where account_id = ${a} and source = 'plan'`;
      expect(await parity(db, a, plus(t0, 2))).toMatchObject({ stored: 75, replayed: 70, violations: [expect.objectContaining({ kind: "grant_sum_mismatch" })] });
    });

    it("sees a lost write on a grant that is no longer in the balance, as a violation and not as a size", async () => {
      const a = await onPlan();
      await spend(a, 30, plus(t0, 1));
      await db`update ledger_grants set remaining = remaining + 5 where account_id = ${a} and source = 'plan'`;
      expect(await parity(db, a, plus(t0, 31))).toMatchObject({ stored: 100, replayed: 100, violations: [expect.objectContaining({ kind: "grant_sum_mismatch" })] });
    });
  });
});
