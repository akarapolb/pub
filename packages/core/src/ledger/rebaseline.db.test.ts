/**
 * Starting an account over, on a real Postgres: the old account is kept as it was and cannot be reached, the new one
 * reads exactly as the statement says, and callers that raced or held the old id are told the truth. Skipped unless
 * TEST_DATABASE_URL names a `*_test` database.
 */
import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importAccount, type OpeningStatement } from "./import.js";
import {
  AccountNotFound, RETIRED_SUFFIX, balanceOf, draw, findAccount, getAccount, grant, listAccounts, openAccount, reconcile, tally,
} from "./ledger.js";
import { parity, renew, setPlan, walletView } from "./plans.js";
import { rebaselineAccount } from "./rebaseline.js";
import { connectLedgerTestDb, dbTestsEnabled, disconnectLedgerTestDb } from "./test-ledger-db.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-06-15T12:00:00Z");
const plus = (d: Date, days: number) => new Date(d.getTime() + days * DAY);
const START = plus(NOW, -10);
const PRODUCT = "rebaseline-test";

describe.skipIf(!dbTestsEnabled)("starting an account over on a real database", () => {
  let db: postgres.Sql;

  beforeAll(async () => {
    db = await connectLedgerTestDb();
  }, 60_000);

  afterAll(disconnectLedgerTestDb);

  const statement = (o: Partial<OpeningStatement> = {}): OpeningStatement => ({
    product: PRODUCT, external_id: randomUUID(), plan: "personal", plan_grant: 100, cycle_start: START, balance: 100, adjustments: 0, used: 0, now: NOW, ...o,
  });
  /** An account that was imported and then went its own way. */
  async function drifted(o: Partial<OpeningStatement> = {}) {
    const s = statement(o);
    const r = await importAccount(db, s);
    if (!r.imported) throw new Error("not imported");
    await draw(db, { account_id: r.account_id, key: "use-1", credits: 25, kind: "usage", now: plus(NOW, 1) });
    await grant(db, { account_id: r.account_id, key: "pay-1", source: "topup", credits: 60, now: plus(NOW, 1) });
    return { s, old: r.account_id };
  }
  const snapshot = async (account_id: string) => ({
    account: (await db`select * from ledger_accounts where id = ${account_id}`)[0],
    grants: await db`select id, source, amount, remaining, effective_at, expires_at from ledger_grants where account_id = ${account_id} order by id`,
    entries: await db`select id, grant_id, kind, delta, at from ledger_entries where account_id = ${account_id} order by id`,
    operations: await db`select key, kind, net from ledger_operations where account_id = ${account_id} order by key`,
  });

  describe("what it does to the old account", () => {
    it("keeps its grants, entries and operations exactly as they were, under a name nothing looks for", async () => {
      const { s, old } = await drifted();
      const before = await snapshot(old);
      const r = await rebaselineAccount(db, { ...s, balance: 140, used: 20, adjustments: 60, now: plus(NOW, 2) });
      expect(r).toMatchObject({ kind: "rebaselined", retired_id: old });
      const after = await snapshot(old);
      expect(after.grants).toEqual(before.grants);
      expect(after.entries).toEqual(before.entries);
      expect(after.operations.filter((o) => o.key !== "retired")).toEqual(before.operations);
      expect(after.account).toMatchObject({ id: old, product: `${PRODUCT}${RETIRED_SUFFIX}`, plan: null, plan_grant: null, cycle_start: null });
      expect(String(after.account?.external_id)).toContain(s.external_id);
      expect(await reconcile(db, old)).toEqual([]);
    });

    it("leaves a note on it saying where it went and what it was", async () => {
      const { s, old } = await drifted();
      const r = await rebaselineAccount(db, { ...s, now: plus(NOW, 2) });
      if (r.kind !== "rebaselined") throw new Error(r.kind);
      const [note] = await db<{ kind: string; net: string; result: Record<string, unknown> }[]>`
        select kind, net, result from ledger_operations where account_id = ${old} and key = 'retired'`;
      expect(note).toMatchObject({ kind: "import", net: "0" });
      expect(note?.result).toMatchObject({
        retired_as: r.retired_as, retired_at: plus(NOW, 2).toISOString(), replaced_by: r.account_id, plan: "personal", plan_grant: "100", cycle_start: START.toISOString(),
      });
    });

    it("cannot be reached any more: by the product's id, by its ledger id, or by the jobs", async () => {
      const { s, old } = await drifted();
      await rebaselineAccount(db, { ...s, now: plus(NOW, 2) });
      const frozen = await snapshot(old);
      expect((await findAccount(db, PRODUCT, s.external_id))?.id).not.toBe(old);
      await expect(getAccount(db, old)).rejects.toBeInstanceOf(AccountNotFound);
      await expect(draw(db, { account_id: old, key: "late", credits: 1, kind: "usage", now: plus(NOW, 3) })).rejects.toBeInstanceOf(AccountNotFound);
      await expect(grant(db, { account_id: old, key: "late", source: "topup", credits: 1, now: plus(NOW, 3) })).rejects.toBeInstanceOf(AccountNotFound);
      await expect(walletView(db, old, plus(NOW, 3))).rejects.toBeInstanceOf(AccountNotFound);
      await expect(setPlan(db, { account_id: old, key: "late", plan: "studio", credits: 1000, now: plus(NOW, 3) })).rejects.toBeInstanceOf(AccountNotFound);
      // The renewal job passes over it, even long after its cycle ended, and the listing does not name it.
      const r = await renew(db, { now: plus(NOW, 90), product: PRODUCT });
      expect(r.failed).toEqual([]);
      expect((await listAccounts(db, { product: PRODUCT })).map((a) => a.id)).not.toContain(old);
      // None of that, nor the attempts above, wrote anything to it: its two operations, its note and its import are all there is.
      expect(await snapshot(old)).toEqual(frozen);
      expect(Number((await db<{ n: string }[]>`select count(*) as n from ledger_operations where account_id = ${old}`)[0]?.n)).toBe(4);
    });
  });

  describe("what it makes", () => {
    it("is an account that reads exactly as the statement says, with nothing of the old one counted in it", async () => {
      const { s } = await drifted();
      // The old books had a top-up of 60 and 25 spent this cycle. The statement says otherwise.
      const r = await rebaselineAccount(db, { ...s, balance: 80, adjustments: 0, used: 20, now: plus(NOW, 2) });
      if (r.kind !== "rebaselined") throw new Error(r.kind);
      expect(await walletView(db, r.account_id, plus(NOW, 2))).toEqual({
        plan: "personal", grant: 100, period_start: START, adjustments: 0, effective_grant: 100, used: 20, balance: 80,
      });
      expect((await parity(db, r.account_id, plus(NOW, 2))).used).toBe(20);
      expect(await tally(db, r.account_id, plus(NOW, 2))).toEqual({ stored: 80, replayed: 80 });
      expect(await reconcile(db, r.account_id)).toEqual([]);
      const [op] = await db<{ net: string }[]>`select net from ledger_operations where account_id = ${r.account_id} and key = 'import'`;
      expect(op?.net).toBe("80");
    });

    it("lays a debt, carried credits and the cycle's adjustments out as an import would", async () => {
      const { s } = await drifted();
      const r = await rebaselineAccount(db, { ...s, balance: -30, used: 130, now: plus(NOW, 2) });
      if (r.kind !== "rebaselined") throw new Error(r.kind);
      expect(await balanceOf(db, r.account_id, plus(NOW, 2))).toMatchObject({ balance: -30, debt: 30 });
      expect(await reconcile(db, r.account_id)).toEqual([]);
      const again = await rebaselineAccount(db, { ...s, balance: 110, adjustments: 30, used: 70, now: plus(NOW, 3) });
      if (again.kind !== "rebaselined") throw new Error(again.kind);
      expect(await walletView(db, again.account_id, plus(NOW, 3))).toMatchObject({ adjustments: 30, effective_grant: 130, used: 20, balance: 110 });
      expect(again.retired_id).toBe(r.account_id);
    });

    it("then behaves like any account: spends, carries and renews", async () => {
      const { s } = await drifted();
      const r = await rebaselineAccount(db, { ...s, balance: 110, adjustments: 30, used: 70, now: plus(NOW, 2) });
      if (r.kind !== "rebaselined") throw new Error(r.kind);
      const spent = await draw(db, { account_id: r.account_id, key: "after", credits: 40, kind: "usage", now: plus(NOW, 3) });
      expect(spent.allocations.map((a) => [a.source, a.credits])).toEqual([["plan", 30], ["import", 10]]);
      await renew(db, { now: plus(START, 31), product: PRODUCT });
      expect(await walletView(db, r.account_id, plus(START, 31))).toMatchObject({ balance: 100 + 70, adjustments: 0 });
      expect(await reconcile(db, r.account_id)).toEqual([]);
    });

    it("can be done again, each time retiring the one before", async () => {
      const { s } = await drifted();
      const first = await rebaselineAccount(db, { ...s, now: plus(NOW, 2) });
      const second = await rebaselineAccount(db, { ...s, now: plus(NOW, 3) });
      const third = await rebaselineAccount(db, { ...s, now: plus(NOW, 3) });
      if (first.kind !== "rebaselined" || second.kind !== "rebaselined" || third.kind !== "rebaselined") throw new Error("not all rebaselined");
      expect(second.retired_id).toBe(first.account_id);
      expect(third.retired_id).toBe(second.account_id);
      expect(new Set([first.retired_as, second.retired_as, third.retired_as]).size).toBe(3);
      expect((await findAccount(db, PRODUCT, s.external_id))?.id).toBe(third.account_id);
    });
  });

  describe("an account that is not there, or is not the one looked at", () => {
    it("is imported when the ledger has none", async () => {
      const s = statement();
      const r = await rebaselineAccount(db, s);
      expect(r).toMatchObject({ kind: "imported" });
      expect(await walletView(db, (r as { account_id: string }).account_id, NOW)).toMatchObject({ balance: 100 });
    });

    it("is left alone when it is not the one the caller looked at, which is what a second caller finds", async () => {
      const { s, old } = await drifted();
      const first = await rebaselineAccount(db, { ...s, now: plus(NOW, 2) }, { expect_id: old });
      if (first.kind !== "rebaselined") throw new Error(first.kind);
      const second = await rebaselineAccount(db, { ...s, now: plus(NOW, 2) }, { expect_id: old });
      expect(second).toEqual({ kind: "already", account_id: first.account_id });
      expect((await findAccount(db, PRODUCT, s.external_id))?.id).toBe(first.account_id);
    });

    it("is replaced once and only once when many callers ask at the same time, each having looked at the same account", async () => {
      // Each caller has a clock of its own, so each would name the retired account differently: only the one that wins may.
      for (let round = 0; round < 4; round++) {
        const { s, old } = await drifted();
        const results = await Promise.all(Array.from({ length: 8 }, (_, i) => rebaselineAccount(db, { ...s, now: plus(NOW, 2 + i / 1000) }, { expect_id: old })));
        const won = results.filter((r) => r.kind === "rebaselined");
        expect(won).toHaveLength(1);
        expect(results.filter((r) => r.kind === "already")).toHaveLength(7);
        const current = await findAccount(db, PRODUCT, s.external_id);
        for (const r of results) expect(r.account_id).toBe(current?.id);
        const retired = await db<{ id: string; external_id: string }[]>`select id, external_id from ledger_accounts where product = ${PRODUCT + RETIRED_SUFFIX} and external_id like ${s.external_id + "%"}`;
        expect(retired).toEqual([{ id: old, external_id: (won[0] as { retired_as: string }).retired_as }]);
      }
    }, 30_000);

    it("is replaced at most once by callers that did not say which account they looked at", async () => {
      const { s } = await drifted();
      const results = await Promise.all(Array.from({ length: 6 }, () => rebaselineAccount(db, { ...s, now: plus(NOW, 2) })));
      expect(results.filter((r) => r.kind === "rebaselined").length).toBeGreaterThanOrEqual(1);
      const retired = await db<{ n: string }[]>`select count(*) as n from ledger_accounts where product = ${PRODUCT + RETIRED_SUFFIX} and external_id like ${s.external_id + "%"}`;
      expect(Number(retired[0]?.n)).toBe(results.filter((r) => r.kind === "rebaselined").length);
      expect(await findAccount(db, PRODUCT, s.external_id)).not.toBeNull();
    });

    it("leaves an account the ledger opened some other way retired like any other, with nothing to carry", async () => {
      const s = statement();
      await openAccount(db, { product: s.product, external_id: s.external_id, plan: { name: "personal", credits: 100, started_at: START } });
      const r = await rebaselineAccount(db, { ...s, balance: 55, used: 45 });
      expect(r).toMatchObject({ kind: "rebaselined" });
      expect(await walletView(db, (r as { account_id: string }).account_id, NOW)).toMatchObject({ balance: 55, used: 45 });
    });
  });

  describe("a statement it cannot hold", () => {
    it("changes nothing, whichever way it is wrong", async () => {
      const { s, old } = await drifted();
      const before = await snapshot(old);
      for (const o of [{ balance: 1.5 }, { used: -1 }, { cycle_start: plus(NOW, 1) }, { plan: "" }]) {
        await expect(rebaselineAccount(db, { ...s, now: NOW, ...o })).rejects.toThrow();
      }
      await expect(rebaselineAccount(db, { ...s, product: `x${RETIRED_SUFFIX}` })).rejects.toThrow(/cannot end in/);
      expect(await snapshot(old)).toEqual(before);
      expect((await findAccount(db, PRODUCT, s.external_id))?.id).toBe(old);
    });
  });
});
