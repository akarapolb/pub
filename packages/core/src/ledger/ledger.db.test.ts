/**
 * The credit ledger against a real Postgres: the rules the schema and the operations hold to, including
 * the ones the wallet this replaces breaks (no idempotency, two separate writes). Skipped unless
 * TEST_DATABASE_URL names a database ending in `_test`; how to run it is in billing/TESTING.md.
 */
import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  AccountNotFound, IdempotencyConflict, InvalidInput, authorize, balanceOf, draw, expireDue, findAccount, getAccount, grant, listAccounts, openAccount,
  reconcile,
} from "./ledger.js";
import { connectLedgerTestDb, dbTestsEnabled, disconnectLedgerTestDb } from "./test-ledger-db.js";

const DAY = 24 * 60 * 60 * 1000;
const t0 = new Date("2026-03-01T00:00:00Z");
const plus = (d: Date, days: number) => new Date(d.getTime() + days * DAY);

describe.skipIf(!dbTestsEnabled)("credit ledger on a real database", () => {
  let db: postgres.Sql;

  beforeAll(async () => {
    db = await connectLedgerTestDb();
  }, 60_000);

  afterAll(disconnectLedgerTestDb);

  const newAccount = async () => (await openAccount(db, { product: "test", external_id: randomUUID() })).id;
  /** The plan's grant for the cycle starting at `period`: in effect from then, gone 30 days later. */
  const planGrant = (account_id: string, credits: number, period = t0, key = `plan:${period.toISOString()}`) =>
    grant(db, { account_id, key, source: "plan", credits, period_start: period, effective_at: period, expires_at: plus(period, 30), now: period });
  const topup = (account_id: string, credits: number, key: string = randomUUID(), now = t0) =>
    grant(db, { account_id, key, source: "topup", credits, now });
  const spend = (account_id: string, credits: number, key: string = randomUUID(), now = t0) =>
    draw(db, { account_id, key, credits, kind: "usage", now });
  const entries = (account_id: string) =>
    db<{ kind: string; delta: string }[]>`select kind, delta from ledger_entries where account_id = ${account_id} order by id`;

  describe("accounts", () => {
    it("opens an account once for a product and external id", async () => {
      const external_id = randomUUID();
      const first = await openAccount(db, { product: "p1", external_id });
      const again = await openAccount(db, { product: "p1", external_id });
      const other = await openAccount(db, { product: "p2", external_id });
      expect(first.created).toBe(true);
      expect(again).toEqual({ id: first.id, created: false });
      expect(other.id).not.toBe(first.id);
    });

    it("refuses an account that does not exist", async () => {
      const ghost = randomUUID();
      await expect(topup(ghost, 10)).rejects.toBeInstanceOf(AccountNotFound);
      await expect(spend(ghost, 10)).rejects.toBeInstanceOf(AccountNotFound);
      await expect(balanceOf(db, ghost)).rejects.toBeInstanceOf(AccountNotFound);
    });

    it("finds an account by the product's own id, with its plan, and says so when there is none", async () => {
      const external_id = randomUUID();
      const { id } = await openAccount(db, { product: "finder", external_id, plan: { name: "studio", credits: 1000, started_at: t0 } });
      expect(await findAccount(db, "finder", external_id)).toEqual({ id, plan: "studio", plan_grant: "1000", cycle_start: t0 });
      expect(await getAccount(db, id)).toEqual({ id, plan: "studio", plan_grant: "1000", cycle_start: t0, created_at: expect.any(Date) });
      expect(await findAccount(db, "finder", randomUUID())).toBeNull();
      expect(await findAccount(db, "someone-else", external_id)).toBeNull();
      await expect(getAccount(db, randomUUID())).rejects.toBeInstanceOf(AccountNotFound);
    });

    it("lists one product's accounts in pages, each once, and nobody else's", async () => {
      const product = `lister-${randomUUID().slice(0, 8)}`;
      const made = await Promise.all(Array.from({ length: 7 }, () => openAccount(db, { product, external_id: randomUUID() })));
      await openAccount(db, { product: `${product}-other`, external_id: randomUUID() });
      const seen: string[] = [];
      for (let after: string | undefined; ; ) {
        const page = await listAccounts(db, { product, after, limit: 3 });
        if (page.length === 0) break;
        expect(page.length).toBeLessThanOrEqual(3);
        seen.push(...page.map((a) => a.id));
        after = page[page.length - 1]!.id;
      }
      expect([...seen].sort()).toEqual(made.map((m) => m.id).sort());
      expect(new Set(seen).size).toBe(7);
    });
  });

  describe("grant", () => {
    it("adds a spendable grant and counts it in the balance", async () => {
      const a = await newAccount();
      const r = await topup(a, 500);
      expect(r).toMatchObject({ credits: 500, repaid: 0, balance_after: 500, duplicate: false });
      expect(await balanceOf(db, a, t0)).toMatchObject({ balance: 500, spendable: 500, debt: 0 });
      expect(await entries(a)).toEqual([{ kind: "grant", delta: "500" }]);
    });

    it("answers a repeated key with the first result and changes nothing", async () => {
      const a = await newAccount();
      const first = await topup(a, 500, "stripe:cs_1");
      const again = await topup(a, 500, "stripe:cs_1", plus(t0, 3));
      expect(again).toMatchObject({ duplicate: true, grant_id: first.grant_id, operation_id: first.operation_id, balance_after: 500 });
      expect((await balanceOf(db, a, t0)).balance).toBe(500);
      expect(await entries(a)).toHaveLength(1);
    });

    it("treats the same key with a different request as a conflict", async () => {
      const a = await newAccount();
      await topup(a, 500, "k1");
      await expect(topup(a, 600, "k1")).rejects.toBeInstanceOf(IdempotencyConflict);
      await expect(spend(a, 500, "k1")).rejects.toBeInstanceOf(IdempotencyConflict);
      expect((await balanceOf(db, a, t0)).balance).toBe(500);
    });

    it("grants once when two requests carry the same key at the same moment", async () => {
      const a = await newAccount();
      const both = await Promise.all([topup(a, 500, "same"), topup(a, 500, "same")]);
      expect(both.filter((r) => !r.duplicate)).toHaveLength(1);
      expect((await balanceOf(db, a, t0)).balance).toBe(500);
      expect(await entries(a)).toHaveLength(1);
    });

    it("leaves a grant that takes effect later out of the balance until then", async () => {
      const a = await newAccount();
      const r = await grant(db, { account_id: a, key: "later", source: "promo", credits: 100, effective_at: plus(t0, 5), now: t0 });
      expect(r.balance_after).toBe(0);
      expect((await balanceOf(db, a, t0)).balance).toBe(0);
      expect((await authorize(db, { account_id: a, credits: 1, now: t0 })).allowed).toBe(false);
      expect((await balanceOf(db, a, plus(t0, 5))).balance).toBe(100);
    });

    it("stops counting an expired grant, and expireDue writes off what is left once", async () => {
      const a = await newAccount();
      await planGrant(a, 1000);
      await topup(a, 200);
      const late = plus(t0, 31);
      expect((await balanceOf(db, a, late)).balance).toBe(200);
      const used = await spend(a, 150, "u1", late);
      expect(used.allocations).toEqual([expect.objectContaining({ source: "topup", credits: 150 })]);

      expect(await expireDue(db, { now: late, account_id: a })).toEqual({ grants: 1, credits: 1000 });
      expect(await expireDue(db, { now: late, account_id: a })).toEqual({ grants: 0, credits: 0 });
      expect(await entries(a)).toContainEqual({ kind: "expire", delta: "-1000" });
      expect((await balanceOf(db, a, late)).balance).toBe(50);
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("rejects input that is not a positive whole number, or a plan grant without its cycle, or an empty life", async () => {
      const a = await newAccount();
      await expect(topup(a, 0)).rejects.toBeInstanceOf(InvalidInput);
      await expect(topup(a, 1.5)).rejects.toBeInstanceOf(InvalidInput);
      await expect(grant(db, { account_id: a, key: "p", source: "plan", credits: 5, now: t0 })).rejects.toBeInstanceOf(InvalidInput);
      await expect(grant(db, { account_id: a, key: "e", source: "promo", credits: 5, effective_at: t0, expires_at: t0, now: t0 })).rejects.toBeInstanceOf(InvalidInput);
      await expect(topup(a, 5, "")).rejects.toBeInstanceOf(InvalidInput);
    });

    it("lets the database refuse a second plan grant for the same cycle, and leaves the books as they were", async () => {
      const a = await newAccount();
      await planGrant(a, 1000, t0, "renew-a");
      await expect(planGrant(a, 1000, t0, "renew-b")).rejects.toThrow();
      expect((await balanceOf(db, a, t0)).balance).toBe(1000);
      expect(await reconcile(db, a)).toEqual([]);
    });
  });

  describe("draw", () => {
    it("spends the grant that expires soonest first, so the plan grant goes before a top-up", async () => {
      const a = await newAccount();
      await topup(a, 100);
      await planGrant(a, 100);
      const first = await spend(a, 60);
      expect(first.allocations).toEqual([expect.objectContaining({ source: "plan", credits: 60 })]);
      const second = await spend(a, 70);
      expect(second.allocations).toEqual([
        expect.objectContaining({ source: "plan", credits: 40 }),
        expect.objectContaining({ source: "topup", credits: 30 }),
      ]);
      expect(second).toMatchObject({ shortfall: 0, balance_after: 70 });
      expect((await balanceOf(db, a, t0)).grants.map((g) => [g.source, g.remaining])).toEqual([["topup", 70]]);
    });

    it("goes by priority before expiry, lower numbers first", async () => {
      const a = await newAccount();
      await planGrant(a, 100);
      await grant(db, { account_id: a, key: "promo", source: "promo", credits: 50, priority: -1, now: t0 });
      const r = await spend(a, 30);
      expect(r.allocations).toEqual([expect.objectContaining({ source: "promo", credits: 30 })]);
    });

    it("puts usage no grant covers on the debt and never refuses it", async () => {
      const a = await newAccount();
      await topup(a, 40);
      const r = await spend(a, 100, "run-1");
      expect(r).toMatchObject({ shortfall: 60, balance_after: -60, duplicate: false });
      expect(await balanceOf(db, a, t0)).toMatchObject({ balance: -60, spendable: 0, debt: 60 });
      expect(await authorize(db, { account_id: a, credits: 1, now: t0 })).toEqual({ allowed: false, balance: -60, shortfall: 61 });
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("clears the debt first when credits arrive", async () => {
      const a = await newAccount();
      await spend(a, 60);
      const r = await topup(a, 100);
      expect(r).toMatchObject({ credits: 100, repaid: 60, balance_after: 40 });
      expect(await balanceOf(db, a, t0)).toMatchObject({ balance: 40, spendable: 40, debt: 0 });
      expect((await entries(a)).filter((e) => e.kind === "repay").map((e) => e.delta).sort()).toEqual(["-60", "60"]);
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("leaves nothing spendable when the new credits are smaller than the debt", async () => {
      const a = await newAccount();
      await spend(a, 60);
      const r = await topup(a, 25);
      expect(r).toMatchObject({ repaid: 25, balance_after: -35 });
      expect(await balanceOf(db, a, t0)).toMatchObject({ balance: -35, spendable: 0, debt: 35 });
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("answers a repeated key with the first result and changes nothing", async () => {
      const a = await newAccount();
      await topup(a, 100);
      const first = await spend(a, 30, "run-1");
      const again = await spend(a, 30, "run-1", plus(t0, 2));
      expect(again).toMatchObject({ duplicate: true, operation_id: first.operation_id, allocations: first.allocations, balance_after: 70 });
      expect((await balanceOf(db, a, t0)).balance).toBe(70);
      expect(await entries(a)).toHaveLength(2);
    });

    it("treats the same key with another amount as a conflict", async () => {
      const a = await newAccount();
      await topup(a, 100);
      await spend(a, 30, "run-1");
      await expect(spend(a, 31, "run-1")).rejects.toBeInstanceOf(IdempotencyConflict);
      expect((await balanceOf(db, a, t0)).balance).toBe(70);
    });

    it("records an adjustment the same way, as its own kind of entry", async () => {
      const a = await newAccount();
      await topup(a, 100);
      const r = await draw(db, { account_id: a, key: "clawback", credits: 40, kind: "adjustment", now: t0 });
      expect(r.balance_after).toBe(60);
      expect(await entries(a)).toContainEqual({ kind: "adjustment", delta: "-40" });
    });

    it("takes credits back from what was bought before the plan grant, where usage takes the plan grant first", async () => {
      const used = await newAccount();
      await planGrant(used, 100);
      await topup(used, 60);
      const r1 = await spend(used, 130);
      expect(r1.allocations.map((x) => [x.source, x.credits])).toEqual([["plan", 100], ["topup", 30]]);

      const refunded = await newAccount();
      await planGrant(refunded, 100);
      await topup(refunded, 60);
      const r2 = await draw(db, { account_id: refunded, key: "refund", credits: 70, kind: "adjustment", now: t0 });
      // The 60 bought go first, and the 10 that are left to take come off the plan grant.
      expect(r2.allocations.map((x) => [x.source, x.credits])).toEqual([["topup", 60], ["plan", 10]]);
      expect(await balanceOf(db, refunded, t0)).toMatchObject({ balance: 90, debt: 0 });
      expect(await reconcile(db, refunded)).toEqual([]);
    });

    it("skips grants that are not in effect yet or have expired", async () => {
      const a = await newAccount();
      await planGrant(a, 100, plus(t0, -40));
      await grant(db, { account_id: a, key: "later", source: "promo", credits: 100, effective_at: plus(t0, 5), now: t0 });
      const r = await spend(a, 10);
      expect(r).toMatchObject({ allocations: [], shortfall: 10, balance_after: -10 });
    });

    it("never loses an update when many draws race: the books end at the exact total", async () => {
      const a = await newAccount();
      await planGrant(a, 100);
      await topup(a, 100);
      const results = await Promise.all(Array.from({ length: 50 }, () => spend(a, 5)));
      expect(results.reduce((sum, r) => sum + r.shortfall, 0)).toBe(50);
      expect(results.flatMap((r) => r.allocations).reduce((sum, x) => sum + x.credits, 0)).toBe(200);
      expect(await balanceOf(db, a, t0)).toMatchObject({ balance: -50, spendable: 0, debt: 50 });
      expect(await reconcile(db, a)).toEqual([]);
    }, 30_000);

    it("applies each key once when every request is delivered twice at the same moment", async () => {
      const a = await newAccount();
      await topup(a, 1000);
      const keys = Array.from({ length: 100 }, (_, i) => `run-${i}`);
      const results = await Promise.all(keys.flatMap((k) => [spend(a, 3, k), spend(a, 3, k)]));
      expect(results.filter((r) => !r.duplicate)).toHaveLength(100);
      expect((await balanceOf(db, a, t0)).balance).toBe(700);
      expect(await reconcile(db, a)).toEqual([]);
    }, 60_000);
  });

  describe("authorize and balance", () => {
    it("allows exactly the balance and denies one more", async () => {
      const a = await newAccount();
      await topup(a, 100);
      expect(await authorize(db, { account_id: a, credits: 100, now: t0 })).toEqual({ allowed: true, balance: 100, shortfall: 0 });
      expect(await authorize(db, { account_id: a, credits: 101, now: t0 })).toEqual({ allowed: false, balance: 100, shortfall: 1 });
      expect((await authorize(db, { account_id: a, credits: 0, now: t0 })).allowed).toBe(true);
    });

    it("lists what can be spent in the order it would be spent", async () => {
      const a = await newAccount();
      await topup(a, 300);
      await planGrant(a, 100);
      await grant(db, { account_id: a, key: "promo", source: "promo", credits: 50, expires_at: plus(t0, 10), now: t0 });
      const { grants, spendable } = await balanceOf(db, a, t0);
      expect(grants.map((g) => g.source)).toEqual(["promo", "plan", "topup"]);
      expect(spendable).toBe(450);
    });
  });

  describe("books", () => {
    it("agree after a mix of grants, draws, repayments and expiry", async () => {
      const a = await newAccount();
      await planGrant(a, 500);
      await topup(a, 200);
      await spend(a, 450);
      await spend(a, 400);
      await topup(a, 300);
      await draw(db, { account_id: a, key: "clawback", credits: 10, kind: "adjustment", now: t0 });
      await expireDue(db, { now: plus(t0, 40), account_id: a });
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("report a grant whose credits were changed outside the ledger", async () => {
      const a = await newAccount();
      const r = await topup(a, 100);
      await db`update ledger_grants set remaining = remaining - 1 where id = ${r.grant_id}`;
      expect(await reconcile(db, a)).toEqual([expect.objectContaining({ kind: "grant_sum_mismatch" })]);
    });

    it("report an operation whose entries do not match what it recorded", async () => {
      const a = await newAccount();
      await topup(a, 100, "k");
      await db`update ledger_operations set net = 999 where account_id = ${a} and key = 'k'`;
      expect(await reconcile(db, a)).toEqual([expect.objectContaining({ kind: "operation_net_mismatch" })]);
    });

    it("cannot be edited: entries are append-only and a grant cannot go below zero", async () => {
      const a = await newAccount();
      const r = await topup(a, 100);
      await expect(db`update ledger_entries set delta = 1 where account_id = ${a}`).rejects.toThrow(/append-only/);
      await expect(db`delete from ledger_entries where account_id = ${a}`).rejects.toThrow(/append-only/);
      await expect(db`update ledger_grants set remaining = -1 where id = ${r.grant_id}`).rejects.toThrow();
    });
  });
});
