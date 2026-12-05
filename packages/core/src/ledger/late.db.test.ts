/**
 * A charge the ledger missed and makes late, against a real Postgres: what it takes from and how it is dated, that it is the
 * same operation as the live charge, and each reason it is refused. Skipped unless TEST_DATABASE_URL names a database ending
 * in `_test`; how to run it is in billing/TESTING.md.
 */
import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AccountNotFound, IdempotencyConflict, InvalidInput, balanceOf, claim, draw, drawClaimed, drawRequest, grant, openAccount, reconcile } from "./ledger.js";
import { lateDraw, lateStatus, type LateResult } from "./late.js";
import { parity, setPlan } from "./plans.js";
import { connectLedgerTestDb, dbTestsEnabled, disconnectLedgerTestDb } from "./test-ledger-db.js";
import { InvalidUsageEvent, prepareUsageEvent, type UsageEventInput } from "./usage-event.js";

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const t0 = new Date("2026-03-01T00:00:00Z");
const plus = (d: Date, days: number) => new Date(d.getTime() + days * DAY);
const PRODUCT = "late-test";

describe.skipIf(!dbTestsEnabled)("a charge the ledger missed, made late", () => {
  let db: postgres.Sql;

  beforeAll(async () => {
    db = await connectLedgerTestDb();
  }, 60_000);

  afterAll(disconnectLedgerTestDb);

  /** An account on a plan that began at `started` (none if `plan: false`), itself opened at `began`, a day before the plan by default. */
  async function account(o: { began?: Date; started?: Date; credits?: number; plan?: boolean } = {}): Promise<string> {
    const { id } = await openAccount(db, {
      product: PRODUCT,
      external_id: randomUUID(),
      plan: o.plan === false ? undefined : { name: "studio", credits: o.credits ?? 1000, started_at: o.started ?? t0 },
    });
    await db`update ledger_accounts set created_at = ${o.began ?? plus(t0, -1)} where id = ${id}`;
    return id;
  }

  const NOW = plus(t0, 10);
  const late = (account_id: string, key: string, credits: number, at: Date, now: Date = NOW): Promise<LateResult> => lateDraw(db, { account_id, key, credits, at, now });
  const topup = (account_id: string, credits: number, now: Date, extra: { expires_at?: Date } = {}) =>
    grant(db, { account_id, key: `topup:${randomUUID()}`, source: "topup", credits, now, ...extra });
  const count = async (table: string, account_id: string) => Number((await db.unsafe(`select count(*) as n from ${table} where account_id = $1`, [account_id]))[0]!.n);
  const entries = (account_id: string) => db<{ kind: string; delta: string; at: Date }[]>`select kind, delta, at from ledger_entries where account_id = ${account_id} order by id`;
  const lots = (account_id: string) => db<{ source: string; amount: string; remaining: string }[]>`select source, amount, remaining from ledger_grants where account_id = ${account_id} order by created_at, id`;
  /** Everything an operation could change, to say that nothing did. */
  const books = async (account_id: string) => ({
    operations: await count("ledger_operations", account_id), entries: await count("ledger_entries", account_id), usage: await count("ledger_usage", account_id),
    lots: await lots(account_id),
  });

  describe("what it does", () => {
    it("takes the credits from the plan grant, dated when the charge happened, and keeps that in the result", async () => {
      const a = await account();
      const r = await late(a, "run:1", 120, plus(t0, 3));
      expect(r).toMatchObject({ kind: "applied", shortfall: 0, balance_after: 880 });
      expect(await entries(a)).toEqual([
        { kind: "grant", delta: "1000", at: t0 },
        { kind: "usage", delta: "-120", at: plus(t0, 3) },
      ]);
      expect((await balanceOf(db, a, NOW)).balance).toBe(880);
      const [op] = await db<{ result: { occurred_at?: string }; created_at: Date }[]>`select result, created_at from ledger_operations where account_id = ${a} and key = 'run:1'`;
      expect(op!.result.occurred_at).toBe(plus(t0, 3).toISOString());
      // It was written now, whenever it happened.
      expect(Math.abs(op!.created_at.getTime() - Date.now())).toBeLessThan(60_000);
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("counts the charge in the cycle's usage on the day it happened", async () => {
      const a = await account();
      await late(a, "run:1", 120, plus(t0, 3));
      const p = await parity(db, a, NOW);
      expect(p.used).toBe(120);
      expect(p.violations).toEqual([]);
      // Before the cycle began it would count for nothing: a window that ends before the charge does not have it.
      expect((await parity(db, a, plus(t0, 2))).used).toBe(0);
    });

    it("writes no usage event when it is given none", async () => {
      const a = await account();
      await late(a, "run:1", 120, plus(t0, 3));
      expect(await count("ledger_usage", a)).toBe(0);
    });

    it("leaves an ordinary charge's result as it was, with no time of its own, and so does a late one that is not late", async () => {
      const a = await account();
      const live = await draw(db, { account_id: a, key: "live", credits: 5, kind: "usage", now: plus(t0, 1) });
      expect(Object.keys(live)).not.toContain("occurred_at");
      await late(a, "same-instant", 5, NOW, NOW);
      const [op] = await db<{ result: Record<string, unknown> }[]>`select result from ledger_operations where account_id = ${a} and key = 'same-instant'`;
      expect(Object.keys(op!.result)).not.toContain("occurred_at");
    });

    it("takes the plan grant first, then what was bought even if it was bought after the charge, and says nothing is owed", async () => {
      const a = await account();
      await topup(a, 300, plus(t0, 2));
      const r = await late(a, "run:1", 1200, plus(t0, 1));
      expect(r).toMatchObject({ kind: "applied", shortfall: 0, balance_after: 100 });
      expect(await lots(a)).toEqual([
        { source: "plan", amount: "1000", remaining: "0" },
        { source: "topup", amount: "300", remaining: "100" },
      ]);
      // The entries carry the day of the charge, not the day of the pack.
      expect((await entries(a)).filter((e) => e.kind === "usage").map((e) => e.at)).toEqual([plus(t0, 1), plus(t0, 1)]);
    });

    it("overdraws when nothing covers it, and says by how much", async () => {
      const a = await account();
      const r = await late(a, "run:1", 1500, plus(t0, 3));
      expect(r).toMatchObject({ kind: "applied", shortfall: 500, balance_after: -500 });
      expect(await balanceOf(db, a, NOW)).toMatchObject({ balance: -500, spendable: 0, debt: 500 });
      expect(await reconcile(db, a)).toEqual([]);
      // Both parts of the charge, what the grant paid and what went on the debt, are dated when it happened.
      const usage = (await entries(a)).filter((e) => e.kind === "usage");
      expect(usage.map((e) => [e.delta, e.at.getTime()])).toEqual([["-1000", plus(t0, 3).getTime()], ["-500", plus(t0, 3).getTime()]]);
    });

    it("adds to a debt that is already there", async () => {
      const a = await account();
      await draw(db, { account_id: a, key: "live", credits: 1100, kind: "usage", now: plus(t0, 1) });
      const r = await late(a, "run:1", 40, plus(t0, 2));
      expect(r).toMatchObject({ kind: "applied", shortfall: 40, balance_after: -140 });
      expect((await balanceOf(db, a, NOW)).debt).toBe(140);
    });

    it("applies to an account that has no plan, whatever day it is dated, so long as it is not older than the account", async () => {
      const a = await account({ plan: false, began: t0 });
      await topup(a, 500, t0);
      expect(await late(a, "run:1", 20, plus(t0, 400), plus(t0, 401))).toMatchObject({ kind: "applied", balance_after: 480 });
      expect(await late(a, "run:2", 20, plus(t0, -1), plus(t0, 401))).toEqual({ kind: "refused", reason: "before_account" });
    });
  });

  describe("the event of a charge", () => {
    const described = (over: Partial<UsageEventInput> = {}): UsageEventInput => ({
      meter: "run", model: "claude-sonnet-4-6", rate_card: "claude-sonnet-4-6@2026-04-01", price_source: "canonical", vendor_usd_micros: 4_500, price_usd_micros: 5_175,
      quantities: { input_tokens: 1000, output_tokens: 100 }, dimensions: { workspace_id: "w1" }, ...over,
    });
    const events = (account_id: string) =>
      db<{ occurred_at: Date; credits: string; meter: string; model: string; rate_card: string; vendor_usd_micros: string; price_usd_micros: string; margin_usd_micros: string; operation_id: string }[]>`
        select occurred_at, credits, meter, model, rate_card, vendor_usd_micros, price_usd_micros, margin_usd_micros, operation_id from ledger_usage where account_id = ${account_id}`;
    const lateWith = (account_id: string, key: string, credits: number, at: Date, event: UsageEventInput | null, now: Date = NOW) => lateDraw(db, { account_id, key, credits, at, now, event });

    it("is kept with the charge, dated when the charge happened, and says what the charge took", async () => {
      const a = await account();
      const r = await lateWith(a, "run:1", 120, plus(t0, 3), described());
      expect(r).toMatchObject({ kind: "applied", shortfall: 0 });
      const [e, ...rest] = await events(a);
      expect(rest).toEqual([]);
      expect(e).toMatchObject({
        occurred_at: plus(t0, 3), credits: "120", meter: "run", model: "claude-sonnet-4-6", rate_card: "claude-sonnet-4-6@2026-04-01",
        vendor_usd_micros: "4500", price_usd_micros: "5175", margin_usd_micros: "675",
      });
      const [op] = await db<{ id: string }[]>`select id from ledger_operations where account_id = ${a} and key = 'run:1'`;
      expect(e!.operation_id).toBe(op!.id);
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("does not change what the charge does: the same entries and the same books with an event as without", async () => {
      const without = await account();
      const withIt = await account();
      await topup(without, 300, plus(t0, 2));
      await topup(withIt, 300, plus(t0, 2));
      await late(without, "run:1", 1200, plus(t0, 1));
      await lateWith(withIt, "run:1", 1200, plus(t0, 1), described());
      const shape = async (id: string) => ({ lots: await lots(id), entries: await entries(id), balance: (await balanceOf(db, id, NOW)).balance });
      expect(await shape(withIt)).toEqual(await shape(without));
    });

    it("says the whole charge's credits when part of it went on the debt", async () => {
      const a = await account();
      const r = await lateWith(a, "run:1", 1500, plus(t0, 3), described());
      expect(r).toMatchObject({ kind: "applied", shortfall: 500 });
      expect((await events(a)).map((e) => e.credits)).toEqual(["1500"]);
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("is refused before anything is written when the ledger will not keep it, so the charge can be made without it", async () => {
      const a = await account();
      const before = await books(a);
      await expect(lateWith(a, "run:1", 120, plus(t0, 3), described({ vendor_usd_micros: -1 }))).rejects.toBeInstanceOf(InvalidUsageEvent);
      await expect(lateWith(a, "run:1", 120, plus(t0, 3), described({ meter: "" }))).rejects.toBeInstanceOf(InvalidUsageEvent);
      expect(await books(a)).toEqual(before);
      expect(await lateWith(a, "run:1", 120, plus(t0, 3), null)).toMatchObject({ kind: "applied" });
      expect(await count("ledger_usage", a)).toBe(0);
    });

    it("is not kept for a charge that is present, which keeps the event it has, or none", async () => {
      const a = await account();
      await draw(db, { account_id: a, key: "kept", credits: 5, kind: "usage", now: plus(t0, 1), event: described({ vendor_usd_micros: 1 }) });
      await draw(db, { account_id: a, key: "bare", credits: 5, kind: "usage", now: plus(t0, 1) });
      expect(await lateWith(a, "kept", 5, plus(t0, 1), described({ vendor_usd_micros: 2 }))).toMatchObject({ kind: "present" });
      expect(await lateWith(a, "bare", 5, plus(t0, 1), described())).toMatchObject({ kind: "present" });
      expect((await events(a)).map((e) => e.vendor_usd_micros)).toEqual(["1"]);
      // A bad one is refused first, as a live charge's is, even for a charge that is there.
      await expect(lateWith(a, "kept", 5, plus(t0, 1), described({ price_usd_micros: -5 }))).rejects.toBeInstanceOf(InvalidUsageEvent);
    });

    it("is not kept for a charge that is refused", async () => {
      const a = await account();
      expect(await lateWith(a, "old", 10, plus(t0, -2), described())).toEqual({ kind: "refused", reason: "before_account" });
      expect(await lateWith(a, "ended", 10, plus(t0, 3), described(), plus(t0, 31))).toEqual({ kind: "refused", reason: "cycle_ended" });
      expect(await count("ledger_usage", a)).toBe(0);
      expect(await count("ledger_operations", a)).toBe(1);
    });

    it("is kept once when eight copies of the charge arrive at the same moment, each with its own", async () => {
      const a = await account();
      const results = await Promise.all(Array.from({ length: 8 }, (_, i) => lateWith(a, "run:1", 50, plus(t0, 3), described({ vendor_usd_micros: 1000 + i }))));
      expect(results.filter((r) => r.kind === "applied")).toHaveLength(1);
      expect(results.filter((r) => r.kind === "present")).toHaveLength(7);
      expect(await events(a)).toHaveLength(1);
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("is kept with the live copy's duplicate making no second one", async () => {
      const a = await account();
      await lateWith(a, "run:1", 50, plus(t0, 3), described());
      const live = await draw(db, { account_id: a, key: "run:1", credits: 50, kind: "usage", now: plus(t0, 4), event: described({ vendor_usd_micros: 9 }) });
      expect(live.duplicate).toBe(true);
      expect((await events(a)).map((e) => e.vendor_usd_micros)).toEqual(["4500"]);
    });
  });

  describe("it is the same operation as the live charge", () => {
    it("is a duplicate when the live copy arrives afterwards, and changes nothing", async () => {
      const a = await account();
      const first = await late(a, "run:1", 120, plus(t0, 3));
      const before = await books(a);
      const again = await draw(db, { account_id: a, key: "run:1", credits: 120, kind: "usage", now: plus(t0, 4) });
      expect(again).toMatchObject({ duplicate: true, operation_id: (first as { operation_id: string }).operation_id });
      expect(await books(a)).toEqual(before);
    });

    it("is present when the live charge was made first, and changes nothing", async () => {
      const a = await account();
      const live = await draw(db, { account_id: a, key: "run:1", credits: 120, kind: "usage", now: plus(t0, 3) });
      const before = await books(a);
      expect(await late(a, "run:1", 120, plus(t0, 3))).toEqual({ kind: "present", operation_id: live.operation_id });
      expect(await books(a)).toEqual(before);
    });

    it("says it is present even for an account that is no longer in a state to take it, because it has it", async () => {
      const a = await account();
      await late(a, "run:1", 120, plus(t0, 3));
      // The cycle has ended since: a new charge for this account would be refused, this one is already there.
      expect(await late(a, "run:1", 120, plus(t0, 3), plus(t0, 45))).toMatchObject({ kind: "present" });
    });

    it("treats the same key for other credits as a conflict, whichever came first, and changes nothing", async () => {
      const a = await account();
      await late(a, "run:1", 120, plus(t0, 3));
      await expect(late(a, "run:1", 121, plus(t0, 3))).rejects.toBeInstanceOf(IdempotencyConflict);
      await draw(db, { account_id: a, key: "live", credits: 5, kind: "usage", now: plus(t0, 4) });
      await expect(late(a, "live", 6, plus(t0, 4))).rejects.toBeInstanceOf(IdempotencyConflict);
      // The same credits taken back instead of charged are another request too, from the live side and the late.
      await expect(draw(db, { account_id: a, key: "run:1", credits: 120, kind: "adjustment", now: plus(t0, 4) })).rejects.toBeInstanceOf(IdempotencyConflict);
      await draw(db, { account_id: a, key: "back", credits: 7, kind: "adjustment", now: plus(t0, 4) });
      await expect(late(a, "back", 7, plus(t0, 4))).rejects.toBeInstanceOf(IdempotencyConflict);
      expect((await balanceOf(db, a, NOW)).balance).toBe(1000 - 120 - 5 - 7);
    });

    it("applies once when eight copies arrive at the same moment", async () => {
      const a = await account();
      const rs = await Promise.all(Array.from({ length: 8 }, () => late(a, "run:1", 120, plus(t0, 3))));
      expect(rs.filter((r) => r.kind === "applied")).toHaveLength(1);
      expect(rs.filter((r) => r.kind === "present")).toHaveLength(7);
      expect((await balanceOf(db, a, NOW)).balance).toBe(880);
      expect(await count("ledger_operations", a)).toBe(2);
    });

    it("applies once when the live copy arrives at the same moment", async () => {
      const a = await account();
      const [l, d] = await Promise.all([
        late(a, "run:1", 120, plus(t0, 3)),
        draw(db, { account_id: a, key: "run:1", credits: 120, kind: "usage", now: plus(t0, 3) }),
      ]);
      expect([l.kind === "applied", d.duplicate === false].filter(Boolean)).toHaveLength(1);
      expect((await balanceOf(db, a, NOW)).balance).toBe(880);
    });
  });

  describe("where the books end up", () => {
    /** A small deterministic generator, so a failure can be run again. */
    const mulberry32 = (seed: number) => () => {
      seed = (seed + 0x6d2b79f5) | 0;
      let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };

    type Event = { at: Date; kind: "topup" | "charge"; credits: number; key: string; late: boolean };

    it("are what they would have been had every charge been made live, for random packs, charges and orders", async () => {
      for (let seed = 1; seed <= 25; seed++) {
        const rand = mulberry32(seed);
        const int = (lo: number, hi: number) => lo + Math.floor(rand() * (hi - lo + 1));
        const plan = int(50, 400);
        const events: Event[] = [];
        for (let i = int(0, 3); i > 0; i--) events.push({ at: new Date(t0.getTime() + int(1, 20) * DAY + events.length * HOUR), kind: "topup", credits: int(20, 300), key: `topup:${seed}:${events.length}`, late: false });
        for (let i = int(2, 10); i > 0; i--) events.push({ at: new Date(t0.getTime() + int(1, 25) * DAY + events.length * HOUR), kind: "charge", credits: int(1, 250), key: `run:${seed}:${events.length}`, late: rand() < 0.5 });
        events.sort((x, y) => x.at.getTime() - y.at.getTime());
        const end = plus(t0, 28);

        const everyLive = await account({ credits: plan });
        for (const e of events) {
          if (e.kind === "topup") await grant(db, { account_id: everyLive, key: e.key, source: "topup", credits: e.credits, now: e.at });
          else await draw(db, { account_id: everyLive, key: e.key, credits: e.credits, kind: "usage", now: e.at });
        }

        const someLate = await account({ credits: plan });
        for (const e of events.filter((x) => !x.late)) {
          if (e.kind === "topup") await grant(db, { account_id: someLate, key: e.key, source: "topup", credits: e.credits, now: e.at });
          else await draw(db, { account_id: someLate, key: e.key, credits: e.credits, kind: "usage", now: e.at });
        }
        for (const e of events.filter((x) => x.late).reverse()) expect(await late(someLate, e.key, e.credits, e.at, end)).toMatchObject({ kind: "applied" });

        const shape = async (id: string) => ({
          lots: (await lots(id)).filter((l) => l.source !== "overdraft").map((l) => [l.source, l.remaining]),
          debt: (await db<{ remaining: string }[]>`select remaining from ledger_grants where account_id = ${id} and source = 'overdraft'`).reduce((s, r) => s - Number(r.remaining), 0),
          used: (await parity(db, id, end)).used,
        });
        expect(await shape(someLate), `seed ${seed}: ${JSON.stringify(events)}`).toEqual(await shape(everyLive));
        expect(await reconcile(db, someLate)).toEqual([]);
      }
    }, 120_000);
  });

  describe("when it is refused", () => {
    /** The refusal, and that nothing was written and the key is still free. */
    async function refused(a: string, key: string, credits: number, at: Date, reason: string, now: Date = NOW) {
      const before = await books(a);
      expect(await late(a, key, credits, at, now)).toEqual({ kind: "refused", reason });
      expect(await books(a)).toEqual(before);
      expect(await lateStatus(db, { account_id: a, key, credits, at, now })).toEqual({ kind: "refused", reason });
      expect(await books(a)).toEqual(before);
    }

    it("when the charge is older than the account, and takes one made at the very moment the account began", async () => {
      const began = plus(t0, 1);
      const a = await account({ began, started: t0 });
      await refused(a, "old", 10, new Date(began.getTime() - 1), "before_account");
      expect(await late(a, "same", 10, began)).toMatchObject({ kind: "applied" });
    });

    it("when the charge is from before the cycle the account is in, and takes one made at the moment it began", async () => {
      const a = await account({ started: plus(t0, 5), began: t0 });
      await refused(a, "old", 10, new Date(plus(t0, 5).getTime() - 1), "cycle_ended");
      expect(await late(a, "same", 10, plus(t0, 5))).toMatchObject({ kind: "applied" });
    });

    it("when the cycle it was made in has ended, even though nothing has begun the next", async () => {
      const a = await account();
      const end = plus(t0, 30);
      await refused(a, "late", 10, plus(t0, 29), "cycle_ended", end);
      expect(await late(a, "just-in-time", 10, plus(t0, 29), new Date(end.getTime() - 1))).toMatchObject({ kind: "applied" });
    });

    it("when a purchase has begun a cycle since", async () => {
      const a = await account();
      await setPlan(db, { account_id: a, key: "buy", plan: "advance", credits: 2000, new_cycle: true, now: plus(t0, 10) });
      await refused(a, "old", 10, plus(t0, 5), "cycle_ended", plus(t0, 12));
      expect(await late(a, "new", 10, plus(t0, 11), plus(t0, 12))).toMatchObject({ kind: "applied" });
    });

    it("when a grant that was in effect at the time has expired since, and not for one that expired before it or has not yet", async () => {
      const a = await account();
      await topup(a, 300, plus(t0, 1), { expires_at: plus(t0, 6) });
      await refused(a, "while-it-was-there", 10, plus(t0, 3), "expired_since");
      expect(await late(a, "after-it", 10, plus(t0, 7))).toMatchObject({ kind: "applied" });
      const b = await account();
      await topup(b, 300, plus(t0, 1), { expires_at: plus(t0, 20) });
      expect(await late(b, "not-yet", 10, plus(t0, 3))).toMatchObject({ kind: "applied" });
    });

    it("taking a grant that expired at the very instant of the charge as gone already, and one that expires at the very instant it is made as expired", async () => {
      const a = await account();
      await topup(a, 300, plus(t0, 1), { expires_at: plus(t0, 3) });
      expect(await late(a, "at-expiry", 10, plus(t0, 3))).toMatchObject({ kind: "applied" });
      const b = await account();
      await topup(b, 300, plus(t0, 1), { expires_at: NOW });
      await refused(b, "at-now", 10, plus(t0, 3), "expired_since");
    });

    it("but not for a grant that was cancelled before it began, which never could have paid it", async () => {
      const a = await account();
      await grant(db, { account_id: a, key: "future", source: "plan", credits: 500, period_start: plus(t0, 5), effective_at: plus(t0, 5), expires_at: plus(t0, 8), now: t0 });
      await setPlan(db, { account_id: a, key: "buy", plan: "advance", credits: 2000, new_cycle: true, now: plus(t0, 4) });
      expect(await late(a, "k", 10, plus(t0, 6))).toMatchObject({ kind: "applied" });
    });

    it("but not for the debt, which has no expiry, and not for a plan grant that has not ended", async () => {
      const a = await account();
      await draw(db, { account_id: a, key: "live", credits: 1100, kind: "usage", now: plus(t0, 1) });
      expect(await late(a, "run:1", 10, plus(t0, 2))).toMatchObject({ kind: "applied", shortfall: 10 });
    });

    it("saying the older reason first when there are two", async () => {
      const a = await account({ started: plus(t0, 5), began: plus(t0, 3) });
      await refused(a, "both", 10, plus(t0, 2), "before_account");
    });

    it("and the charge can be made live afterwards under the same key, because nothing of it was kept", async () => {
      const a = await account();
      await refused(a, "later", 10, plus(t0, 29), "cycle_ended", plus(t0, 31));
      const r = await draw(db, { account_id: a, key: "later", credits: 10, kind: "usage", now: plus(t0, 29) });
      expect(r.duplicate).toBe(false);
    });
  });

  describe("what it will not take", () => {
    it("an account that does not exist, or that was started over", async () => {
      const ghost = randomUUID();
      await expect(late(ghost, "k", 10, plus(t0, 1))).rejects.toBeInstanceOf(AccountNotFound);
      await expect(lateStatus(db, { account_id: ghost, key: "k", credits: 10, at: plus(t0, 1), now: NOW })).rejects.toBeInstanceOf(AccountNotFound);
      const a = await account();
      await db`update ledger_accounts set product = ${`${PRODUCT}#retired`}, external_id = ${`gone#${randomUUID()}`} where id = ${a}`;
      await expect(late(a, "k", 10, plus(t0, 1))).rejects.toBeInstanceOf(AccountNotFound);
      await expect(lateStatus(db, { account_id: a, key: "k", credits: 10, at: plus(t0, 1), now: NOW })).rejects.toBeInstanceOf(AccountNotFound);
      // A charge that a live account would refuse is not refused by one that is gone: there is nobody to refuse it, and the caller must look again.
      await expect(late(a, "older", 10, plus(t0, -5))).rejects.toBeInstanceOf(AccountNotFound);
      await expect(lateStatus(db, { account_id: a, key: "older", credits: 10, at: plus(t0, -5), now: NOW })).rejects.toBeInstanceOf(AccountNotFound);
      expect(await count("ledger_operations", a)).toBe(1);
    });

    it("credits that are not a whole number of one or more, a key that is empty, or dates that cannot be", async () => {
      const a = await account();
      const ask = (o: Partial<{ credits: number; key: string; at: Date; now: Date }>) => ({ account_id: a, key: "k", credits: 10, at: plus(t0, 1), now: NOW, ...o });
      for (const credits of [0, -3, 1.5, Number.NaN, Number.MAX_SAFE_INTEGER + 2]) {
        await expect(lateDraw(db, ask({ credits }))).rejects.toBeInstanceOf(InvalidInput);
        await expect(lateStatus(db, ask({ credits }))).rejects.toBeInstanceOf(InvalidInput);
      }
      await expect(lateDraw(db, ask({ key: "" }))).rejects.toBeInstanceOf(InvalidInput);
      await expect(lateDraw(db, ask({ at: new Date("nope") }))).rejects.toBeInstanceOf(InvalidInput);
      await expect(lateDraw(db, ask({ now: new Date("nope") }))).rejects.toBeInstanceOf(InvalidInput);
      await expect(lateDraw(db, ask({ at: new Date(NOW.getTime() + 1) }))).rejects.toBeInstanceOf(InvalidInput);
      await expect(lateStatus(db, ask({ at: new Date(NOW.getTime() + 1) }))).rejects.toBeInstanceOf(InvalidInput);
      expect(await count("ledger_operations", a)).toBe(1);
    });

    it("takes a charge made at the very time it is made", async () => {
      const a = await account();
      expect(await late(a, "k", 10, NOW, NOW)).toMatchObject({ kind: "applied" });
    });
  });

  describe("how it is made", () => {
    it("decides under the account's lock: it waits for a writer that is changing the account and goes by what the writer left", async () => {
      const a = await account();
      let locked!: () => void;
      const held = new Promise<void>((resolve) => (locked = resolve));
      const writer = db.begin(async (tx) => {
        await tx`select id from ledger_accounts where id = ${a} for update`;
        locked();
        await new Promise((resolve) => setTimeout(resolve, 500));
        await tx`update ledger_accounts set cycle_start = ${plus(t0, 5)} where id = ${a}`;
      });
      await held;
      // Asked while the writer holds the account, it waits, and then sees the cycle that began after the charge.
      const result = await late(a, "k", 10, plus(t0, 3));
      await writer;
      expect(result).toEqual({ kind: "refused", reason: "cycle_ended" });
      expect(await count("ledger_operations", a)).toBe(1);
    });

    it("dates an event with the charge and not with the time it was made, wherever the charge is made from", async () => {
      const a = await account();
      const input = { account_id: a, key: "ev", credits: 7, kind: "usage" as const };
      await db.begin(async (tx) => {
        const c = await claim(tx, { account_id: a, key: "ev", kind: "draw", request: drawRequest(input) });
        await drawClaimed(tx, c, input, { now: NOW, at: plus(t0, 3), event: prepareUsageEvent({ meter: "run", price_source: "canonical", vendor_usd_micros: 1, price_usd_micros: 2 }) });
      });
      const [e] = await db<{ occurred_at: Date }[]>`select occurred_at from ledger_usage where account_id = ${a}`;
      expect(e!.occurred_at).toEqual(plus(t0, 3));
      expect(await reconcile(db, a)).toEqual([]);
    });
  });

  describe("saying what it would do", () => {
    it("says what it would do and then does it, for each way it can go, and writes nothing itself", async () => {
      const cases: Array<{ name: string; setup: (a: string) => Promise<void>; at: Date; now: Date; status: unknown; result: unknown }> = [
        { name: "apply", setup: async () => {}, at: plus(t0, 3), now: NOW, status: { kind: "would_apply" }, result: { kind: "applied" } },
        { name: "before", setup: async () => {}, at: plus(t0, -2), now: NOW, status: { kind: "refused", reason: "before_account" }, result: { kind: "refused", reason: "before_account" } },
        { name: "ended", setup: async () => {}, at: plus(t0, 3), now: plus(t0, 31), status: { kind: "refused", reason: "cycle_ended" }, result: { kind: "refused", reason: "cycle_ended" } },
        {
          name: "expired", setup: async (a) => { await topup(a, 50, plus(t0, 1), { expires_at: plus(t0, 6) }); },
          at: plus(t0, 3), now: NOW, status: { kind: "refused", reason: "expired_since" }, result: { kind: "refused", reason: "expired_since" },
        },
        {
          name: "there", setup: async (a) => { await draw(db, { account_id: a, key: "k", credits: 10, kind: "usage", now: plus(t0, 3) }); },
          at: plus(t0, 3), now: NOW, status: { kind: "present" }, result: { kind: "present" },
        },
      ];
      for (const c of cases) {
        const a = await account();
        await c.setup(a);
        const before = await books(a);
        const status = await lateStatus(db, { account_id: a, key: "k", credits: 10, at: c.at, now: c.now });
        expect(status, c.name).toMatchObject(c.status as object);
        expect(await books(a), `${c.name}: asking changed the books`).toEqual(before);
        const result = await late(a, "k", 10, c.at, c.now);
        expect(result, c.name).toMatchObject(c.result as object);
        if (status.kind === "present") expect((result as { operation_id: string }).operation_id).toBe(status.operation_id);
      }
    });
  });
});
