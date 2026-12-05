/**
 * Usage events on a real Postgres: kept with the charge in one transaction, once for a key, checked by reconcile, and
 * read back by meter, model, rate-card version, price source, account, day and dimension. Skipped unless
 * TEST_DATABASE_URL names a `*_test` database; how to run it is in billing/TESTING.md.
 */
import { randomUUID } from "node:crypto";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { importAccount } from "./import.js";
import { IdempotencyConflict, InvalidInput, RETIRED_SUFFIX, balanceOf, draw, grant, openAccount, reconcile } from "./ledger.js";
import { rebaselineAccount } from "./rebaseline.js";
import { connectLedgerTestDb, dbTestsEnabled, disconnectLedgerTestDb } from "./test-ledger-db.js";
import { listUsage, usageReport, type UsageGroupBy, type UsageRow } from "./usage.js";
import { InvalidUsageEvent, ensureUsageSchema, hasUsageEvents, type UsageEventInput } from "./usage-event.js";

const DAY = 24 * 60 * 60 * 1000;
const t0 = new Date("2026-03-01T00:00:00Z");
const at = (days: number, hours = 0) => new Date(t0.getTime() + days * DAY + hours * 3_600_000);

const event = (o: Partial<UsageEventInput> = {}): UsageEventInput => ({
  meter: "run", model: "claude-sonnet-4-6", rate_card: "claude-sonnet-4-6@2026-04-01", price_source: "canonical",
  vendor_usd_micros: 1_000, price_usd_micros: 1_150, quantities: { input_tokens: 100, output_tokens: 20 }, dimensions: { workspace_id: "w1", agent_id: "a1" }, ...o,
});

describe.skipIf(!dbTestsEnabled)("usage events on a real database", () => {
  let db: postgres.Sql;

  beforeAll(async () => {
    db = await connectLedgerTestDb();
  }, 60_000);
  afterAll(disconnectLedgerTestDb);

  const account = async (product = "usage-test", external_id: string = randomUUID()) => (await openAccount(db, { product, external_id })).id;
  const charge = (account_id: string, credits: number, e: UsageEventInput | null, now = t0, key: string = randomUUID()) =>
    draw(db, { account_id, key, credits, kind: "usage", now, event: e });
  const counts = async (account_id: string) => ({
    operations: Number((await db`select count(*) from ledger_operations where account_id = ${account_id}`)[0]!.count),
    entries: Number((await db`select count(*) from ledger_entries where account_id = ${account_id}`)[0]!.count),
    events: Number((await db`select count(*) from ledger_usage where account_id = ${account_id}`)[0]!.count),
  });

  describe("recording an event with a charge", () => {
    it("keeps what the caller said with the charge, at the charge's time, and the margin as the price less the vendor's cost", async () => {
      const a = await account();
      const e = event({ ref: { collection: "docs" } });
      const r = await charge(a, 12, e, at(3, 5));
      const [kept] = await listUsage(db, a);
      expect(kept).toEqual({
        id: r.event_id, account_id: a, operation_id: r.operation_id, occurred_at: at(3, 5), meter: "run", model: "claude-sonnet-4-6",
        rate_card: "claude-sonnet-4-6@2026-04-01", price_source: "canonical", credits: 12, vendor_usd_micros: 1_000, price_usd_micros: 1_150,
        margin_usd_micros: 150, quantities: { input_tokens: 100, output_tokens: 20 }, dimensions: { workspace_id: "w1", agent_id: "a1" }, ref: { collection: "docs" },
      });
    });

    it("keeps a loss as a negative margin", async () => {
      const a = await account();
      await charge(a, 1, event({ vendor_usd_micros: 900, price_usd_micros: 400 }));
      expect((await listUsage(db, a))[0]).toMatchObject({ vendor_usd_micros: 900, price_usd_micros: 400, margin_usd_micros: -500 });
    });

    it("keeps an event for a charge that overdraws: the credits are the whole charge, not what the grants covered", async () => {
      const a = await account();
      await grant(db, { account_id: a, key: "g", source: "topup", credits: 5, now: t0 });
      const r = await charge(a, 12, event());
      expect(r.shortfall).toBe(7);
      expect((await listUsage(db, a))[0]!.credits).toBe(12);
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("records nothing for a charge that came without one, and still takes the credits", async () => {
      const a = await account();
      const r = await charge(a, 12, null);
      const plain = await draw(db, { account_id: a, key: randomUUID(), credits: 3, kind: "usage", now: t0 });
      expect(r.event_id).toBeUndefined();
      expect(plain.event_id).toBeUndefined();
      expect(await counts(a)).toEqual({ operations: 2, entries: 2, events: 0 });
      expect((await balanceOf(db, a, t0)).balance).toBe(-15);
    });

    it("gives the event's id in the result of the charge, and the same one when the key comes again", async () => {
      const a = await account();
      const key = randomUUID();
      const first = await charge(a, 4, event(), t0, key);
      const again = await charge(a, 4, event(), t0, key);
      expect(first.duplicate).toBe(false);
      expect(again.duplicate).toBe(true);
      expect(again.event_id).toBe(first.event_id);
      expect(first.event_id).toMatch(/^[0-9a-f-]{36}$/);
    });

    it("records the event once when the key arrives twice, and once when it arrives many times at the same moment", async () => {
      const a = await account();
      const key = randomUUID();
      await charge(a, 4, event(), t0, key);
      await charge(a, 4, event(), t0, key);
      const racing = randomUUID();
      const results = await Promise.all(Array.from({ length: 8 }, () => charge(a, 6, event(), t0, racing)));
      expect(results.filter((r) => !r.duplicate)).toHaveLength(1);
      expect(new Set(results.map((r) => r.event_id)).size).toBe(1);
      expect(await counts(a)).toMatchObject({ events: 2 });
      expect((await balanceOf(db, a, t0)).balance).toBe(-10);
    });

    it("keeps the first request's event when the key comes again with another, as the first request's result stands", async () => {
      const a = await account();
      const key = randomUUID();
      await charge(a, 4, event({ vendor_usd_micros: 111 }), t0, key);
      const again = await charge(a, 4, event({ vendor_usd_micros: 999, model: "other" }), t0, key);
      expect(again.duplicate).toBe(true);
      const events = await listUsage(db, a);
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({ vendor_usd_micros: 111, model: "claude-sonnet-4-6" });
    });

    it("records no event when the key comes again with one after the first had none: the first request's result stands", async () => {
      const a = await account();
      const key = randomUUID();
      await charge(a, 4, null, t0, key);
      const again = await charge(a, 4, event(), t0, key);
      expect(again.duplicate).toBe(true);
      expect(await listUsage(db, a)).toEqual([]);
    });

    it("still refuses a key used for a different amount, whatever the events say", async () => {
      const a = await account();
      const key = randomUUID();
      await charge(a, 4, event(), t0, key);
      await expect(charge(a, 5, event(), t0, key)).rejects.toBeInstanceOf(IdempotencyConflict);
      expect(await counts(a)).toEqual({ operations: 1, entries: 1, events: 1 });
    });

    it("does nothing at all with an event it cannot keep, and the same key can be used again afterwards", async () => {
      const a = await account();
      const key = randomUUID();
      await expect(charge(a, 4, event({ price_usd_micros: -1 }), t0, key)).rejects.toBeInstanceOf(InvalidUsageEvent);
      await expect(charge(a, 4, event({ meter: "" }), t0, key)).rejects.toThrow(/meter must be 1 to 64/);
      expect(await counts(a)).toEqual({ operations: 0, entries: 0, events: 0 });
      const r = await charge(a, 4, event(), t0, key);
      expect(r.duplicate).toBe(false);
      expect(await counts(a)).toEqual({ operations: 1, entries: 1, events: 1 });
    });

    it("refuses an event on credits taken back: an event describes metered work", async () => {
      const a = await account();
      await expect(draw(db, { account_id: a, key: randomUUID(), credits: 3, kind: "adjustment", now: t0, event: event() })).rejects.toThrow(/only a usage charge has one/);
      expect(await counts(a)).toEqual({ operations: 0, entries: 0, events: 0 });
    });

    it("makes the charge and its event together or not at all: if the event cannot be written, the credits are not taken", async () => {
      const a = await account();
      await db.unsafe(`create function usage_has_no_room() returns trigger language plpgsql as $$ begin raise exception 'no room for the event'; end $$`);
      await db.unsafe("create trigger usage_has_no_room before insert on ledger_usage for each row execute function usage_has_no_room()");
      try {
        await expect(charge(a, 9, event())).rejects.toThrow(/no room for the event/);
        expect(await counts(a)).toEqual({ operations: 0, entries: 0, events: 0 });
        expect((await balanceOf(db, a, t0)).balance).toBe(0);
        // The same charge without an event is not affected.
        await charge(a, 9, null);
      } finally {
        await db.unsafe("drop trigger usage_has_no_room on ledger_usage");
        await db.unsafe("drop function usage_has_no_room()");
      }
      expect(await counts(a)).toEqual({ operations: 1, entries: 1, events: 0 });
    });

    it("does not take the event of another account's charge: the account of an event is the charge's", async () => {
      const a = await account();
      const b = await account();
      await charge(a, 2, event({ meter: "a-meter" }));
      await charge(b, 3, event({ meter: "b-meter" }));
      expect((await listUsage(db, a)).map((e) => e.meter)).toEqual(["a-meter"]);
      expect((await listUsage(db, b)).map((e) => e.meter)).toEqual(["b-meter"]);
    });
  });

  describe("what the table holds to", () => {
    const row = (account_id: string, operation_id: string, o: Record<string, unknown> = {}) => ({
      account_id, operation_id, occurred_at: t0, meter: "run", price_source: "canonical", credits: 1, vendor_usd_micros: 1, price_usd_micros: 1, ...o,
    });
    const insert = (r: Record<string, unknown>) => db`insert into ledger_usage ${db(r, ...Object.keys(r))}`;

    it("is append-only: an event cannot be changed or taken out", async () => {
      const a = await account();
      await charge(a, 2, event());
      await expect(db`update ledger_usage set credits = 99 where account_id = ${a}`).rejects.toThrow(/append-only/);
      await expect(db`delete from ledger_usage where account_id = ${a}`).rejects.toThrow(/append-only/);
      expect((await listUsage(db, a))[0]!.credits).toBe(2);
    });

    it("works out the margin itself, so it cannot be written to disagree", async () => {
      const a = await account();
      const r = await charge(a, 2, null);
      await expect(insert(row(a, r.operation_id, { margin_usd_micros: 5 }))).rejects.toThrow(/margin_usd_micros/);
    });

    it("refuses what no honest writer would send: no credits, a negative cost, a blank meter or source, a list for an object", async () => {
      const a = await account();
      for (const bad of [{ credits: 0 }, { vendor_usd_micros: -1 }, { price_usd_micros: -1 }, { meter: "" }, { price_source: "" }]) {
        const r = await charge(a, 2, null);
        await expect(insert(row(a, r.operation_id, bad))).rejects.toThrow();
      }
      const r = await charge(a, 2, null);
      await expect(db`insert into ledger_usage (account_id, operation_id, occurred_at, meter, price_source, credits, vendor_usd_micros, price_usd_micros, quantities)
                      values (${a}, ${r.operation_id}, ${t0}, 'run', 'canonical', 1, 1, 1, '[1]'::jsonb)`).rejects.toThrow();
      await expect(db`insert into ledger_usage (account_id, operation_id, occurred_at, meter, price_source, credits, vendor_usd_micros, price_usd_micros, dimensions)
                      values (${a}, ${r.operation_id}, ${t0}, 'run', 'canonical', 1, 1, 1, '"x"'::jsonb)`).rejects.toThrow();
    });

    it("has one event for a charge, whoever writes it", async () => {
      const a = await account();
      const r = await charge(a, 2, event());
      await expect(insert(row(a, r.operation_id))).rejects.toThrow(/duplicate key|unique/);
    });

    it("has events only for accounts and charges that exist", async () => {
      const a = await account();
      const r = await charge(a, 2, null);
      await expect(insert(row(randomUUID(), r.operation_id))).rejects.toThrow(/foreign key/);
      await expect(insert(row(a, randomUUID()))).rejects.toThrow(/foreign key/);
    });
  });

  describe("reconcile", () => {
    it("finds nothing wrong with the events of ordinary charges, including ones that overdraw and ones that span grants", async () => {
      const a = await account();
      await grant(db, { account_id: a, key: "g1", source: "topup", credits: 5, now: t0 });
      await grant(db, { account_id: a, key: "g2", source: "promo", credits: 5, now: t0 });
      await charge(a, 7, event());
      await charge(a, 9, event());
      await charge(a, 2, null);
      expect(await reconcile(db, a)).toEqual([]);
    });

    it("flags an event that names other credits than its charge took", async () => {
      const a = await account();
      const r = await charge(a, 6, null);
      await db`insert into ledger_usage (account_id, operation_id, occurred_at, meter, price_source, credits, vendor_usd_micros, price_usd_micros)
               values (${a}, ${r.operation_id}, ${t0}, 'run', 'canonical', 9, 1, 1)`;
      const v = await reconcile(db, a);
      expect(v).toHaveLength(1);
      expect(v[0]).toMatchObject({ kind: "usage_event_mismatch" });
      expect(v[0]!.detail).toMatch(/says 9 credits but its charge took 6/);
    });

    it("flags an event that points at an operation that is not a charge, and one that points at another account's", async () => {
      const a = await account();
      const b = await account();
      const g = await grant(db, { account_id: a, key: "pay", source: "topup", credits: 5, now: t0 });
      const other = await charge(b, 3, null);
      await db`insert into ledger_usage (account_id, operation_id, occurred_at, meter, price_source, credits, vendor_usd_micros, price_usd_micros)
               values (${a}, ${g.operation_id}, ${t0}, 'run', 'canonical', 5, 1, 1), (${a}, ${other.operation_id}, ${t0}, 'run', 'canonical', 3, 1, 1)`;
      const v = await reconcile(db, a);
      expect(v.map((x) => x.kind)).toEqual(expect.arrayContaining(["usage_event_mismatch"]));
      expect(v.filter((x) => /not a charge of this account/.test(x.detail))).toHaveLength(2);
    });

    it("flags an event on credits taken back: an event describes metered work, whoever writes it", async () => {
      const a = await account();
      await grant(db, { account_id: a, key: "g", source: "topup", credits: 10, now: t0 });
      const back = await draw(db, { account_id: a, key: randomUUID(), credits: 4, kind: "adjustment", now: t0 });
      await db`insert into ledger_usage (account_id, operation_id, occurred_at, meter, price_source, credits, vendor_usd_micros, price_usd_micros)
               values (${a}, ${back.operation_id}, ${t0}, 'run', 'canonical', 4, 1, 1)`;
      const v = await reconcile(db, a);
      expect(v).toHaveLength(1);
      expect(v[0]).toMatchObject({ kind: "usage_event_mismatch" });
      expect(v[0]!.detail).toMatch(/says 4 credits but its charge took 0/);
    });

    it("leaves another account's events out of this account's check", async () => {
      const a = await account();
      const b = await account();
      const r = await charge(b, 6, null);
      await db`insert into ledger_usage (account_id, operation_id, occurred_at, meter, price_source, credits, vendor_usd_micros, price_usd_micros)
               values (${b}, ${r.operation_id}, ${t0}, 'run', 'canonical', 9, 1, 1)`;
      expect(await reconcile(db, a)).toEqual([]);
      expect(await reconcile(db, b)).toHaveLength(1);
    });
  });

  describe("the table itself", () => {
    it("is told apart: hasUsageEvents says whether the ledger has it", async () => {
      expect(await hasUsageEvents(db)).toBe(true);
    });

    it("is made in a ledger that lacks it, with its indexes and its guard, and then takes an event; asking again changes nothing", async () => {
      const a = await account();
      await db.unsafe("drop table ledger_usage");
      expect(await hasUsageEvents(db)).toBe(false);
      await ensureUsageSchema(db);
      expect(await hasUsageEvents(db)).toBe(true);
      const names = (await db<{ indexname: string }[]>`select indexname from pg_indexes where tablename = 'ledger_usage' and schemaname = current_schema()`).map((r) => r.indexname);
      expect(names).toEqual(expect.arrayContaining(["ledger_usage_account", "ledger_usage_time"]));
      await charge(a, 3, event({ meter: "after" }));
      await expect(db`delete from ledger_usage`).rejects.toThrow(/append-only/);
      expect((await listUsage(db, a)).map((e) => e.meter)).toEqual(["after"]);
      // Asking again with the table there changes nothing.
      await ensureUsageSchema(db);
      expect(await listUsage(db, a)).toHaveLength(1);
    });

    it("is made once when many processes ask at the same moment", async () => {
      await db.unsafe("drop table ledger_usage");
      await Promise.all(Array.from({ length: 8 }, () => ensureUsageSchema(db)));
      expect(await hasUsageEvents(db)).toBe(true);
    });

    it("needs no DDL and no turn when it is there, so a role that may only read and write can start", async () => {
      let begun = 0;
      const spy = new Proxy(db, {
        get(target, prop, receiver) {
          if (prop === "begin") {
            return (...a: unknown[]) => {
              begun += 1;
              return (target.begin as (...x: unknown[]) => Promise<unknown>)(...a);
            };
          }
          return Reflect.get(target, prop, receiver);
        },
      }) as postgres.Sql;
      await ensureUsageSchema(spy);
      expect(begun).toBe(0);
      await db.unsafe("drop table ledger_usage");
      await ensureUsageSchema(spy);
      expect(begun).toBe(1);
    });
  });

  describe("reading usage", () => {
    const PRODUCT = `usage-read-${randomUUID().slice(0, 8)}`;
    const OTHER = `${PRODUCT}-other`;
    /** What the fixture charges: who, when, how much, and what the event says. */
    interface Charge {
      acct: string;
      when: Date;
      credits: number;
      event: UsageEventInput | null;
    }
    const sonnet = { model: "claude-sonnet-4-6", rate_card: "claude-sonnet-4-6@2026-04-01" };
    const haiku = { model: "claude-haiku-4-5", rate_card: "claude-haiku-4-5@2026-04-01" };
    const FIXTURE: Charge[] = [
      { acct: "acct-1", when: at(0, 12), credits: 10, event: event({ ...sonnet, vendor_usd_micros: 900, price_usd_micros: 1_035, quantities: { input_tokens: 1000, output_tokens: 100 }, dimensions: { workspace_id: "w1", agent_id: "a1" } }) },
      { acct: "acct-1", when: new Date(at(1).getTime() - 1), credits: 20, event: event({ ...sonnet, vendor_usd_micros: 1_800, price_usd_micros: 2_070, quantities: { input_tokens: 2000, output_tokens: 200 }, dimensions: { workspace_id: "w1", agent_id: "a1" } }) },
      { acct: "acct-1", when: at(1), credits: 5, event: event({ ...haiku, vendor_usd_micros: 400, price_usd_micros: 460, quantities: { input_tokens: 500, output_tokens: 50, cache_read_tokens: 100 }, dimensions: { workspace_id: "w1", agent_id: "a2" } }) },
      { acct: "acct-2", when: at(1, 10), credits: 1, event: event({ meter: "kb_search_embed", model: "text-embedding-3-small", rate_card: "text-embedding-3-small@2026-05-03", vendor_usd_micros: 1, price_usd_micros: 1, quantities: { input_tokens: 20 }, dimensions: { workspace_id: "w2" }, ref: { collection: "docs" } }) },
      { acct: "acct-2", when: at(2), credits: 50, event: event({ model: "mystery-model", rate_card: "__fallback__@2025-01-01", price_source: "fallback", vendor_usd_micros: 4_500, price_usd_micros: 5_175, quantities: { input_tokens: 9000, output_tokens: 900 }, dimensions: { workspace_id: "w2", agent_id: "a3" } }) },
      { acct: "acct-2", when: at(2, 1), credits: 7, event: event({ model: null, rate_card: null, vendor_usd_micros: 100, price_usd_micros: 115, quantities: {}, dimensions: {} }) },
      // Charges that came without an event, and credits taken back, which are not metered work.
      { acct: "acct-1", when: at(0, 13), credits: 3, event: null },
      { acct: "acct-2", when: at(2, 2), credits: 4, event: null },
    ];
    const events = FIXTURE.filter((c): c is Charge & { event: UsageEventInput } => c.event !== null);
    let ids: Record<string, string> = {};

    beforeAll(async () => {
      ids = { "acct-1": await account(PRODUCT, "acct-1"), "acct-2": await account(PRODUCT, "acct-2") };
      for (const c of FIXTURE) await charge(ids[c.acct]!, c.credits, c.event, c.when);
      await draw(db, { account_id: ids["acct-1"]!, key: randomUUID(), credits: 2, kind: "adjustment", now: at(0, 14) });
      // Another product's usage must never show here.
      const stranger = await account(OTHER, "acct-1");
      await charge(stranger, 1000, event({ vendor_usd_micros: 77_777, price_usd_micros: 88_888 }), at(0, 12));
      // An account that came over from another system with usage in the cycle: its usage entries are not metered charges.
      await importAccount(db, { product: PRODUCT, external_id: "imported", plan: "personal", plan_grant: 100, cycle_start: at(-1), balance: 60, adjustments: 0, used: 40, now: at(0) });
    }, 60_000);

    const total = (pick: (c: Charge & { event: UsageEventInput }) => number) => events.reduce((n, c) => n + pick(c), 0);
    /** The same grouping worked out here, as the test's own oracle. */
    function expected(keyOf: (c: Charge & { event: UsageEventInput }) => string | null, source = events) {
      const groups = new Map<string | null, typeof events>();
      for (const c of source) groups.set(keyOf(c), [...(groups.get(keyOf(c)) ?? []), c]);
      return [...groups.entries()]
        .map(([key, list]) => ({
          key,
          events: list.length,
          credits: list.reduce((n, c) => n + c.credits, 0),
          vendor_usd_micros: list.reduce((n, c) => n + c.event.vendor_usd_micros, 0),
          price_usd_micros: list.reduce((n, c) => n + c.event.price_usd_micros, 0),
        }))
        .sort((a, b) => b.credits - a.credits || (a.key === null ? 1 : b.key === null ? -1 : a.key.localeCompare(b.key)));
    }
    const shape = (rows: UsageRow[]) => rows.map((r) => ({ key: r.key, events: r.events, credits: r.credits, vendor_usd_micros: r.vendor_usd_micros, price_usd_micros: r.price_usd_micros }));
    const report = (q: Partial<Parameters<typeof usageReport>[1]> = {}) => usageReport(db, { product: PRODUCT, ...q });

    it("adds up the whole product: events, credits, the vendor's cost, the price, the margin and what was counted", async () => {
      const r = await report();
      expect(r.total).toEqual({
        events: 6, credits: 93, vendor_usd_micros: 7_701, price_usd_micros: 8_856, margin_usd_micros: 1_155,
        quantities: { input_tokens: 12_520, output_tokens: 1_250, cache_read_tokens: 100, cache_write_tokens: 0 },
      });
      expect(r.total.credits).toBe(total((c) => c.credits));
      expect(r.total.margin_usd_micros).toBe(r.total.price_usd_micros - r.total.vendor_usd_micros);
      expect(r.rows).toEqual([]);
      expect(r.truncated).toBe(false);
    });

    it("reads the margin from what each event kept, so it is the sum of the margins and not a rate applied to a sum", async () => {
      const r = await report({ group_by: "model" });
      for (const row of r.rows) expect(row.margin_usd_micros).toBe(row.price_usd_micros - row.vendor_usd_micros);
      expect(r.rows.reduce((n, x) => n + x.margin_usd_micros, 0)).toBe(r.total.margin_usd_micros);
    });

    it.each<[UsageGroupBy, (c: Charge & { event: UsageEventInput }) => string | null]>([
      ["meter", (c) => c.event.meter],
      ["model", (c) => c.event.model ?? null],
      ["price_source", (c) => c.event.price_source],
      ["rate_card", (c) => c.event.rate_card ?? null],
      ["account", (c) => c.acct],
      ["dimension:workspace_id", (c) => c.event.dimensions?.workspace_id ?? null],
      ["dimension:agent_id", (c) => c.event.dimensions?.agent_id ?? null],
    ])("groups by %s, largest first, and the rows add up to the total", async (group_by, keyOf) => {
      const r = await report({ group_by });
      expect(shape(r.rows)).toEqual(expected(keyOf));
      expect(r.rows.reduce((n, x) => n + x.events, 0)).toBe(r.total.events);
      expect(r.rows.reduce((n, x) => n + x.credits, 0)).toBe(r.total.credits);
      for (const name of Object.keys(r.total.quantities)) expect(r.rows.reduce((n, x) => n + (x.quantities[name] ?? 0), 0)).toBe(r.total.quantities[name]);
    });

    it("puts events with no model, or none of a dimension, in a row of their own with a null key", async () => {
      const r = await report({ group_by: "model" });
      expect(r.rows.find((x) => x.key === null)).toMatchObject({ events: 1, credits: 7 });
      const d = await report({ group_by: "dimension:agent_id" });
      expect(d.rows.find((x) => x.key === null)).toMatchObject({ events: 2, credits: 8 });
    });

    it("orders rows of the same size by their key, and the row with no key last", async () => {
      const product = `usage-ties-${randomUUID().slice(0, 8)}`;
      const a = await account(product);
      const models: Array<string | null> = ["b", null, "a"];
      for (const [i, model] of models.entries()) await charge(a, 3, event({ model }), at(0, i + 1));
      expect((await usageReport(db, { product, group_by: "model" })).rows.map((x) => x.key)).toEqual(["a", "b", null]);
    });

    it("groups by day in UTC, oldest first, with an event a millisecond before midnight on the day before", async () => {
      const r = await report({ group_by: "day" });
      // 2026-03-01T23:59:59.999Z is the 1st; 2026-03-02T00:00:00Z is the 2nd.
      expect(r.rows.map((x) => [x.key, x.events, x.credits])).toEqual([["2026-03-01", 2, 30], ["2026-03-02", 2, 6], ["2026-03-03", 2, 57]]);
    });

    it("counts a window from its start up to, and not including, its end", async () => {
      const exactly = await report({ since: at(1), until: at(2) });
      expect(exactly.total.events).toBe(2);
      expect(exactly.total.credits).toBe(5 + 1);
      const one = await report({ since: at(0, 12), until: new Date(at(0, 12).getTime() + 1) });
      expect(one.total.events).toBe(1);
      const none = await report({ since: at(5), until: at(6) });
      expect(none.total).toMatchObject({ events: 0, credits: 0, vendor_usd_micros: 0, margin_usd_micros: 0 });
      const before = await report({ until: at(1) });
      expect(before.total.events).toBe(2);
    });

    it("narrows to one account by the product's own id, and by meter, model, price source and rate card", async () => {
      expect((await report({ account: "acct-1" })).total).toMatchObject({ events: 3, credits: 35 });
      expect((await report({ account: "acct-2" })).total).toMatchObject({ events: 3, credits: 58 });
      expect((await report({ account: "nobody" })).total.events).toBe(0);
      expect((await report({ meter: "kb_search_embed" })).total).toMatchObject({ events: 1, credits: 1 });
      expect((await report({ model: "mystery-model" })).total).toMatchObject({ events: 1, credits: 50 });
      expect((await report({ price_source: "fallback" })).total).toMatchObject({ events: 1, credits: 50 });
      expect((await report({ rate_card: "claude-haiku-4-5@2026-04-01" })).total).toMatchObject({ events: 1, credits: 5 });
      expect((await report({ account: "acct-1", model: "claude-sonnet-4-6", since: at(0, 13) })).total).toMatchObject({ events: 1, credits: 20 });
    });

    it("never counts another product's events, and the other product sees only its own", async () => {
      const mine = await report();
      const theirs = await usageReport(db, { product: OTHER });
      expect(mine.total.vendor_usd_micros).toBe(total((c) => c.event.vendor_usd_micros));
      expect(theirs.total).toMatchObject({ events: 1, credits: 1000, vendor_usd_micros: 77_777, price_usd_micros: 88_888 });
    });

    it("cuts the rows at the limit, keeps the total whole, and says it was cut", async () => {
      const cut = await report({ group_by: "model", limit: 2 });
      expect(cut.rows).toHaveLength(2);
      expect(cut.truncated).toBe(true);
      expect(cut.total.events).toBe(6);
      // Five groups: a limit of exactly five shows them all and says nothing was cut.
      const exact = await report({ group_by: "model", limit: 5 });
      expect(exact.rows).toHaveLength(5);
      expect(exact.truncated).toBe(false);
      expect((await report({ group_by: "model", limit: 4 })).truncated).toBe(true);
    });

    it("returns the largest hundred groups unless told otherwise, and says the rest were left out of the rows and not the total", async () => {
      const product = `usage-many-${randomUUID().slice(0, 8)}`;
      // An account for each, so the charges do not wait for one another.
      await Promise.all(Array.from({ length: 101 }, async (_, i) => charge(await account(product), i + 1, event({ model: `m-${i}` }), at(0, 1))));
      const r = await usageReport(db, { product, group_by: "model" });
      expect(r.rows).toHaveLength(100);
      expect(r.truncated).toBe(true);
      expect(r.rows.some((x) => x.key === "m-0")).toBe(false);
      expect(r.rows[0]).toMatchObject({ key: "m-100", credits: 101 });
      expect(r.total).toMatchObject({ events: 101, credits: (101 * 102) / 2 });
    }, 30_000);

    it("adds up the quantities it is asked for, zero where nothing was counted, whole or not", async () => {
      const product = `usage-qty-${randomUUID().slice(0, 8)}`;
      const a = await account(product);
      await charge(a, 1, event({ meter: "voice", quantities: { minutes: 1.5 }, dimensions: {} }), at(0, 1));
      await charge(a, 1, event({ meter: "voice", quantities: { minutes: 2.25 }, dimensions: {} }), at(0, 2));
      await charge(a, 1, event({ meter: "run", quantities: { input_tokens: 10 }, dimensions: {} }), at(0, 3));
      const r = await usageReport(db, { product, meter: "voice", quantities: ["minutes", "input_tokens", "not_counted"] });
      expect(r.total.quantities).toEqual({ minutes: 3.75, input_tokens: 0, not_counted: 0 });
      expect((await usageReport(db, { product, quantities: [] })).total.quantities).toEqual({});
      const all = await usageReport(db, { product, group_by: "meter", quantities: ["minutes"] });
      expect(all.rows.find((x) => x.key === "voice")!.quantities).toEqual({ minutes: 3.75 });
      expect(all.rows.find((x) => x.key === "run")!.quantities).toEqual({ minutes: 0 });
    });

    it("says how much of what was charged came with an event, over the same product, account and window, whatever else it is narrowed by", async () => {
      const r = await report({ since: at(0), until: at(3) });
      // Six described charges (93 credits) and two without an event (3 and 4); credits taken back and the import's usage are not metered charges.
      expect(r.coverage).toEqual({ charges: 8, charged_credits: 100, described: 6, described_credits: 93 });
      const narrowed = await report({ since: at(0), until: at(3), meter: "kb_search_embed", model: "x" });
      expect(narrowed.coverage).toEqual(r.coverage);
      const acct = await report({ account: "acct-2", since: at(0), until: at(3) });
      expect(acct.coverage).toEqual({ charges: 4, charged_credits: 62, described: 3, described_credits: 58 });
      const late = await report({ since: at(1), until: at(3) });
      expect(late.coverage).toEqual({ charges: 5, charged_credits: 67, described: 4, described_credits: 63 });
      // A window's end is not in it: the 50-credit charge made at exactly at(2) is left out of [at(0), at(2)).
      const early = await report({ since: at(0), until: at(2) });
      expect(early.coverage).toEqual({ charges: 5, charged_credits: 39, described: 4, described_credits: 36 });
      expect(early.total).toMatchObject({ events: 4, credits: 36 });
    });

    it("counts the stranger's charges only for the stranger", async () => {
      const theirs = await usageReport(db, { product: OTHER });
      expect(theirs.coverage).toEqual({ charges: 1, charged_credits: 1000, described: 1, described_credits: 1000 });
    });

    it("says there were none for a product that has none", async () => {
      const r = await usageReport(db, { product: "nobody-here", group_by: "model" });
      expect(r.total).toMatchObject({ events: 0, credits: 0 });
      expect(r.rows).toEqual([]);
      expect(r.coverage).toEqual({ charges: 0, charged_credits: 0, described: 0, described_credits: 0 });
    });

    it("counts the events of an account that was started over, under the product's own id, as one account", async () => {
      const product = `usage-moved-${randomUUID().slice(0, 8)}`;
      const external_id = randomUUID();
      const old = await account(product, external_id);
      await charge(old, 5, event({ vendor_usd_micros: 100, price_usd_micros: 115 }), at(0, 1));
      const r = await rebaselineAccount(db, { product, external_id, plan: "personal", plan_grant: 100, cycle_start: at(0), balance: 80, adjustments: 0, used: 20, now: at(0, 2) });
      if (r.kind !== "rebaselined") throw new Error(r.kind);
      await charge(r.account_id, 7, event({ vendor_usd_micros: 200, price_usd_micros: 230 }), at(0, 3));
      expect(r.retired_id).toBe(old);
      expect((await db`select product from ledger_accounts where id = ${old}`)[0]!.product).toBe(`${product}${RETIRED_SUFFIX}`);

      const by = await usageReport(db, { product, group_by: "account" });
      expect(by.rows.map((x) => [x.key, x.events, x.credits, x.vendor_usd_micros])).toEqual([[external_id, 2, 12, 300]]);
      expect((await usageReport(db, { product, account: external_id })).total).toMatchObject({ events: 2, credits: 12 });
      expect((await usageReport(db, { product })).coverage).toEqual({ charges: 2, charged_credits: 12, described: 2, described_credits: 12 });
    });

    it("reads sums past the size of a 32-bit number exactly", async () => {
      const product = `usage-big-${randomUUID().slice(0, 8)}`;
      const a = await account(product);
      for (const n of [1, 2, 3]) await charge(a, 1, event({ vendor_usd_micros: 4_000_000_000 + n, price_usd_micros: 5_000_000_000 + n }), at(0, n));
      expect((await usageReport(db, { product })).total).toMatchObject({ vendor_usd_micros: 12_000_000_006, price_usd_micros: 15_000_000_006, margin_usd_micros: 3_000_000_000 });
    });

    it("says so, and does not round, when a sum is too large to be a number it can hold exactly", async () => {
      const product = `usage-huge-${randomUUID().slice(0, 8)}`;
      const a = await account(product);
      await charge(a, 1, event({ vendor_usd_micros: Number.MAX_SAFE_INTEGER, price_usd_micros: Number.MAX_SAFE_INTEGER }), at(0, 1));
      await charge(a, 1, event({ vendor_usd_micros: Number.MAX_SAFE_INTEGER, price_usd_micros: Number.MAX_SAFE_INTEGER }), at(0, 2));
      await expect(usageReport(db, { product })).rejects.toThrow(/too large to read as a number/);
    });

    it("refuses what makes no sense, before it reads anything", async () => {
      const bad: Array<[Partial<Parameters<typeof usageReport>[1]>, RegExp]> = [
        [{ product: "" }, /product must be/],
        [{ product: `x${RETIRED_SUFFIX}` }, /product must be/],
        [{ group_by: "colour" as UsageGroupBy }, /cannot group by "colour"/],
        [{ group_by: "dimension:Bad" as UsageGroupBy }, /cannot group by/],
        [{ group_by: "dimension:" as UsageGroupBy }, /cannot group by/],
        [{ since: new Date("nope") }, /since must be a valid date/],
        [{ until: "2026" as unknown as Date }, /until must be a valid date/],
        [{ since: at(2), until: at(1) }, /since must not be after until/],
        [{ limit: 0 }, /limit must be a whole number from 1 to 1000/],
        [{ limit: 1001 }, /limit must be a whole number from 1 to 1000/],
        [{ limit: 1.5 }, /limit must be a whole number/],
        [{ quantities: ["Bad"] }, /quantities must be at most 8 names/],
        [{ quantities: Array.from({ length: 9 }, (_, i) => `q${i}`) }, /quantities must be at most 8 names/],
      ];
      // Eight names are fine.
      await expect(report({ quantities: Array.from({ length: 8 }, (_, i) => `q${i}`) })).resolves.toBeDefined();
      for (const [q, why] of bad) {
        await expect(report(q), JSON.stringify(q)).rejects.toThrow(InvalidInput);
        await expect(report(q), JSON.stringify(q)).rejects.toThrow(why);
      }
    });

    it("takes a window of nothing: since and until the same moment", async () => {
      expect((await report({ since: at(1), until: at(1) })).total.events).toBe(0);
    });

    it("lists one account's events, newest first, a page at a time", async () => {
      const first = await listUsage(db, ids["acct-1"]!, { limit: 2 });
      expect(first).toHaveLength(2);
      expect(first[0]!.occurred_at.getTime()).toBeGreaterThanOrEqual(first[1]!.occurred_at.getTime());
      const next = await listUsage(db, ids["acct-1"]!, { limit: 50, before: first[1]!.occurred_at });
      expect(next.every((e) => e.occurred_at < first[1]!.occurred_at)).toBe(true);
      const everything = await listUsage(db, ids["acct-1"]!, { limit: 500 });
      expect(everything.filter((e) => e.meter === "run").length).toBeGreaterThanOrEqual(3);
      expect(everything.every((e) => e.account_id === ids["acct-1"])).toBe(true);
      expect(everything.some((e) => e.meter === "kb_search_embed")).toBe(false);
      await expect(listUsage(db, ids["acct-1"]!, { limit: 0 })).rejects.toThrow(InvalidInput);
      expect(await listUsage(db, randomUUID())).toEqual([]);
    });
  });
});
