/**
 * Bringing an account over with a balance, on a real Postgres: what is written, that it can be asked for twice,
 * and that the account then behaves like any other. Skipped unless TEST_DATABASE_URL names a `*_test` database.
 */
import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importAccount, openingBooks, type OpeningStatement } from "./import.js";
import { balanceOf, draw, findAccount, openAccount, reconcile, tally } from "./ledger.js";
import { parity, renew, walletView } from "./plans.js";
import { connectLedgerTestDb, dbTestsEnabled, disconnectLedgerTestDb } from "./test-ledger-db.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-06-15T12:00:00Z");
const plus = (d: Date, days: number) => new Date(d.getTime() + days * DAY);
const START = plus(NOW, -10);
const PRODUCT = "import-test";

describe.skipIf(!dbTestsEnabled)("importing an account on a real database", () => {
  let db: postgres.Sql;

  beforeAll(async () => {
    db = await connectLedgerTestDb();
  }, 60_000);

  afterAll(disconnectLedgerTestDb);

  const statement = (o: Partial<OpeningStatement> = {}): OpeningStatement => ({
    product: PRODUCT, external_id: randomUUID(), plan: "personal", plan_grant: 100, cycle_start: START, balance: 100, adjustments: 0, used: 0, now: NOW, ...o,
  });
  const imported = async (o: Partial<OpeningStatement> = {}) => {
    const s = statement(o);
    const r = await importAccount(db, s);
    if (!r.imported) throw new Error(`not imported: ${r.reason}`);
    return { ...r, s };
  };
  const entryCount = async (account_id: string) => Number((await db<{ n: string }[]>`select count(*) as n from ledger_entries where account_id = ${account_id}`)[0]?.n);
  const spendOrder = (r: { allocations: { source: string; credits: number }[] }) => r.allocations.map((a) => [a.source, a.credits]);

  describe("what is written", () => {
    it("opens the account on its plan and cycle, with the balance laid out as the plan grant and what was bought", async () => {
      // Grant 100, 50 carried in, 30 bought this cycle, 70 spent.
      const { account_id } = await imported({ balance: 110, adjustments: 30, used: 70 });
      expect(await walletView(db, account_id, NOW)).toEqual({
        plan: "personal", grant: 100, period_start: START, adjustments: 30, effective_grant: 130, used: 20, balance: 110,
      });
      const { grants } = await balanceOf(db, account_id, NOW);
      expect(grants.map((g) => [g.source, g.remaining])).toEqual([["plan", 30], ["import", 80]]);
      expect(await reconcile(db, account_id)).toEqual([]);
      expect(await tally(db, account_id, NOW)).toEqual({ stored: 110, replayed: 110 });
    });

    it("books a debt as the overdraft row, with usage past the grant as its cause", async () => {
      const { account_id } = await imported({ balance: -30, used: 130 });
      expect(await balanceOf(db, account_id, NOW)).toMatchObject({ balance: -30, spendable: 0, debt: 30 });
      expect((await parity(db, account_id, NOW)).used).toBe(130);
      expect(await reconcile(db, account_id)).toEqual([]);
    });

    it("leaves a plan that grants nothing with no grants at all", async () => {
      const { account_id } = await imported({ plan_grant: 0, balance: 0 });
      expect(await walletView(db, account_id, NOW)).toMatchObject({ grant: 0, balance: 0 });
      expect(await balanceOf(db, account_id, NOW)).toMatchObject({ grants: [], debt: 0 });
      expect(await reconcile(db, account_id)).toEqual([]);
    });

    it("records what it was told, and the split it made, on the import operation", async () => {
      const { account_id, s } = await imported({ balance: 110, adjustments: 30, used: 70 });
      const [op] = await db<{ kind: string; net: string; result: { statement: Record<string, unknown>; plan_left: number; bought_left: number; debt: number; carried_in: number } }[]>`
        select kind, net, result from ledger_operations where account_id = ${account_id} and key = 'import'`;
      expect(op).toMatchObject({ kind: "import", net: "110" });
      expect(op?.result).toMatchObject({
        statement: { plan: "personal", plan_grant: 100, cycle_start: s.cycle_start.toISOString(), balance: 110, adjustments: 30, used: 70, taken_at: NOW.toISOString() },
        plan_left: 30, bought_left: 80, debt: 0, carried_in: 50,
      });
    });

    it("writes nothing when the statement is not one it can hold", async () => {
      for (const o of [{ balance: 1.5 }, { used: -1 }, { cycle_start: plus(NOW, 1) }]) {
        const s = statement(o);
        await expect(importAccount(db, s), JSON.stringify(o)).rejects.toThrow();
        expect(await findAccount(db, PRODUCT, s.external_id)).toBeNull();
      }
    });
  });

  describe("asking again", () => {
    it("changes nothing the second time, even with a different statement", async () => {
      const { account_id, s } = await imported({ balance: 110, adjustments: 30, used: 70 });
      const before = await entryCount(account_id);
      const again = await importAccount(db, { ...s, balance: 5, used: 95, adjustments: 0 });
      expect(again).toEqual({ imported: false, account_id, reason: "already_imported" });
      expect(await entryCount(account_id)).toBe(before);
      expect((await balanceOf(db, account_id, NOW)).balance).toBe(110);
    });

    it("leaves an account that was opened some other way alone", async () => {
      const s = statement({ balance: 70, used: 30 });
      const { id } = await openAccount(db, { product: PRODUCT, external_id: s.external_id, plan: { name: "studio", credits: 1000, started_at: START } });
      expect(await importAccount(db, s)).toEqual({ imported: false, account_id: id, reason: "exists" });
      expect(await walletView(db, id, NOW)).toMatchObject({ plan: "studio", grant: 1000, balance: 1000 });
    });

    it("imports once when several importers ask at the same moment", async () => {
      const s = statement({ balance: 110, adjustments: 30, used: 70 });
      const results = await Promise.all(Array.from({ length: 8 }, () => importAccount(db, s)));
      expect(results.filter((r) => r.imported)).toHaveLength(1);
      expect(results.filter((r) => !r.imported).every((r) => !r.imported && r.reason === "already_imported")).toBe(true);
      const id = results[0]!.account_id;
      expect((await balanceOf(db, id, NOW)).balance).toBe(110);
      expect(await reconcile(db, id)).toEqual([]);
    });
  });

  describe("afterwards the account is like any other", () => {
    it("spends the plan grant first and then what was bought", async () => {
      const { account_id } = await imported({ balance: 110, adjustments: 30, used: 70 });
      const r = await draw(db, { account_id, key: "run-1", credits: 40, kind: "usage", now: NOW });
      expect(spendOrder(r)).toEqual([["plan", 30], ["import", 10]]);
      expect(r.balance_after).toBe(70);
    });

    it("takes credits back off what was bought first", async () => {
      const { account_id } = await imported({ balance: 110, adjustments: 30, used: 70 });
      const r = await draw(db, { account_id, key: "refund-1", credits: 90, kind: "adjustment", now: NOW });
      expect(spendOrder(r)).toEqual([["import", 80], ["plan", 10]]);
    });

    it("carries what was bought into the next cycle, and drops what was left of the plan grant", async () => {
      const { account_id } = await imported({ balance: 110, adjustments: 30, used: 70 });
      const boundary = plus(START, 30);
      expect(await walletView(db, account_id, plus(boundary, 1))).toMatchObject({ balance: 100 + 80, adjustments: 0, period_start: boundary });
      expect(await reconcile(db, account_id)).toEqual([]);
    });

    it("forgives an imported debt when the next cycle begins, as the wallet does", async () => {
      const { account_id } = await imported({ balance: -30, used: 130 });
      expect(await walletView(db, account_id, plus(START, 31))).toMatchObject({ balance: 100 });
    });

    it("begins the next cycle at once for an account whose cycle was already over, and loses the old grant's leftover", async () => {
      const start = plus(NOW, -45);
      const { account_id } = await imported({ cycle_start: start, balance: 110, adjustments: 30, used: 70 });
      expect(await balanceOf(db, account_id, plus(start, 29))).toMatchObject({ balance: 110 });
      // Past its boundary the old grant is not spendable, and the account renews on first touch or on the job.
      expect(await renew(db, { now: NOW, account_id })).toMatchObject({ examined: 1, renewed: 1 });
      expect(await walletView(db, account_id, NOW)).toMatchObject({ balance: 100 + 80, period_start: plus(start, 30) });
      expect(await reconcile(db, account_id)).toEqual([]);
    });

    it("writes off what was left of the old plan grant like any expired grant", async () => {
      const { account_id } = await imported({ balance: 110, adjustments: 30, used: 70 });
      const { expireDue } = await import("./ledger.js");
      expect(await expireDue(db, { now: plus(START, 31), account_id })).toEqual({ grants: 1, credits: 30 });
      expect(await reconcile(db, account_id)).toEqual([]);
    });
  });

  describe("whatever the statement says", () => {
    it("agrees with its own books for a few hundred shapes of account", async () => {
      let seed = 5;
      const r = () => {
        seed = (seed * 1664525 + 1013904223) % 4294967296;
        return seed / 4294967296;
      };
      const pick = (max: number) => Math.floor(r() * (max + 1));
      for (let i = 0; i < 300; i++) {
        const o: Partial<OpeningStatement> = {
          plan_grant: r() < 0.1 ? 0 : pick(2000),
          balance: pick(4000) - 1000,
          adjustments: pick(1500) - 700,
          used: pick(3000),
          cycle_start: plus(NOW, -pick(29)),
        };
        const s = statement(o);
        const books = openingBooks(s);
        const res = await importAccount(db, s);
        if (!res.imported) throw new Error("not imported");
        const label = JSON.stringify(o);
        const view = await walletView(db, res.account_id, NOW);
        expect(view.balance, label).toBe(s.balance);
        expect(view.adjustments, label).toBe(s.adjustments);
        expect(view.grant, label).toBe(s.plan_grant);
        expect(view.period_start, label).toEqual(s.cycle_start);
        expect(await reconcile(db, res.account_id), label).toEqual([]);
        const t = await tally(db, res.account_id, NOW);
        expect(t.stored, label).toBe(t.replayed);
        expect(res.books.net, label).toBe(books.net);
      }
    }, 120_000);
  });
});
