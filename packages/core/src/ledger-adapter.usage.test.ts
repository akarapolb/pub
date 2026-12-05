/**
 * What the ledger adapter makes of what the host says about a charge: the money in whole micro-dollars, the text the ledger
 * will keep, and nothing thrown whatever it is handed. No database.
 */
import { describe, expect, it, vi } from "vitest";
import { createLedgerBilling } from "./ledger-adapter.js";
import type { LedgerDb } from "./ledger/ledger.js";
import { toMicros, usageEventOf } from "./usage-event-of.js";
import { USAGE_LIMITS, prepareUsageEvent } from "./ledger/usage-event.js";
import type { UsageDetail, UsageRecord } from "./port.js";

const meter = (o: Partial<UsageDetail["meter"]> = {}): UsageDetail["meter"] => ({ vendor_usd: 0.0009, cost_usd: 0.001035, price_source: "canonical", rate_card: "claude-sonnet-4-6@2026-04-01", ...o });
/** A run's record with what the host would say about it, changed by `detail`; with null, a run that says nothing. */
const run = (detail: Partial<UsageDetail> | null = {}): UsageRecord => ({
  kind: "run", account_id: "a", idempotency_key: "r1", credits: 11,
  ...(detail === null ? {} : { detail: { model: "claude-sonnet-4-6", quantities: { input_tokens: 1000, output_tokens: 100 }, meter: meter(), dimensions: { workspace_id: "w1", agent_id: "a1" }, ...detail } }),
});
const usage = (o: Partial<Extract<UsageRecord, { kind: "usage" }>> = {}): UsageRecord => ({
  kind: "usage", account_id: "a", idempotency_key: "u1", credits: 1, meter_sku: "kb_search_embed",
  detail: { model: "text-embedding-3-small", quantities: { input_tokens: 20 }, meter: meter({ vendor_usd: 0.0000004, cost_usd: 0.00000046, rate_card: "text-embedding-3-small@2026-05-03" }), dimensions: { workspace_id: "w2" } }, ...o,
});
const x = (n: number) => "x".repeat(n);

describe("toMicros", () => {
  it("is the meter's dollars in whole micro-dollars, to the nearest", () => {
    expect(toMicros(1.15)).toBe(1_150_000);
    expect(toMicros(0.001035)).toBe(1_035);
    expect(toMicros(0)).toBe(0);
    expect(toMicros(0.0000004)).toBe(0);
    expect(toMicros(0.0000006)).toBe(1);
    expect(toMicros(0.0000014)).toBe(1);
    expect(toMicros(0.0000016)).toBe(2);
  });

  it("is nothing for what is not an amount of money: negative, not a number, not finite, not a number at all", () => {
    for (const bad of [-0.000001, Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "1", null, undefined, {}, [], 5n]) expect(toMicros(bad)).toBeNull();
  });

  it("is nothing for a sum too large to be exact, and exact right up to it", () => {
    expect(toMicros(9_000_000_000)).toBe(9_000_000_000_000_000);
    expect(toMicros(9_100_000_000)).toBeNull();
    expect(toMicros(1e300)).toBeNull();
  });
});

describe("usageEventOf", () => {
  describe("what it makes of a charge", () => {
    it("describes a run: meter run, the model asked for, the row that priced it, the price source, the money, what was counted, who it was for", () => {
      expect(usageEventOf(run())).toEqual({
        meter: "run", model: "claude-sonnet-4-6", rate_card: "claude-sonnet-4-6@2026-04-01", price_source: "canonical",
        vendor_usd_micros: 900, price_usd_micros: 1_035, quantities: { input_tokens: 1000, output_tokens: 100 },
        dimensions: { workspace_id: "w1", agent_id: "a1" }, ref: null,
      });
    });

    it("describes a usage charge by its sku, and keeps its ref", () => {
      const ev = usageEventOf(usage({ ref: { collection: "docs", n: 3 } }));
      expect(ev).toMatchObject({ meter: "kb_search_embed", model: "text-embedding-3-small", vendor_usd_micros: 0, price_usd_micros: 0, ref: { collection: "docs", n: 3 }, quantities: { input_tokens: 20 } });
    });

    it("prices from what the meter returned, and not from the record's own cost_usd", () => {
      const ev = usageEventOf(usage({ cost_usd: 99 }));
      expect(ev!.price_usd_micros).toBe(0);
    });

    it("keeps nothing of a run's meter name: it is run whatever else is on the record", () => {
      expect(usageEventOf({ ...run(), meter_sku: "other" } as UsageRecord)!.meter).toBe("run");
    });

    it("is not an event at all when the host said nothing about what the meter worked out", () => {
      expect(usageEventOf(run(null))).toBeNull();
      expect(usageEventOf({ ...usage(), detail: undefined } as UsageRecord)).toBeNull();
      expect(usageEventOf({ ...run(), detail: "x" } as unknown as UsageRecord)).toBeNull();
      expect(usageEventOf({ ...run(), detail: null } as unknown as UsageRecord)).toBeNull();
      expect(usageEventOf({ ...run(), detail: { model: "m" } } as unknown as UsageRecord)).toBeNull();
      expect(usageEventOf({ ...run(), detail: { meter: null } } as unknown as UsageRecord)).toBeNull();
    });
  });

  describe("the money and the source, without which it says nothing true", () => {
    it.each([
      ["a vendor cost that is not a number", { vendor_usd: Number.NaN }],
      ["a vendor cost below zero", { vendor_usd: -0.1 }],
      ["a price that is text", { cost_usd: "0.001" as unknown as number }],
      ["a price that is infinite", { cost_usd: Number.POSITIVE_INFINITY }],
      ["no price source", { price_source: undefined as never }],
      ["a price source of spaces", { price_source: "   " as never }],
      ["a price source that is a number", { price_source: 5 as never }],
    ])("is not an event when there is %s: a guessed cost would be worse than none", (_, over) => {
      expect(usageEventOf(run({ meter: meter(over) }))).toBeNull();
    });

    it("cuts a long price source and a rate card instead of refusing them", () => {
      const ev = usageEventOf(run({ meter: meter({ price_source: x(60) as never, rate_card: x(300) }) }))!;
      expect(ev.price_source).toBe(x(USAGE_LIMITS.price_source));
      expect(ev.rate_card).toBe(x(USAGE_LIMITS.rate_card));
    });

    it("keeps the event without a rate card when the meter named none", () => {
      expect(usageEventOf(run({ meter: meter({ rate_card: undefined as unknown as string }) }))!.rate_card).toBeNull();
      expect(usageEventOf(run({ meter: meter({ rate_card: "  " }) }))!.rate_card).toBeNull();
    });
  });

  describe("the words", () => {
    it("trims the model, turns control characters into spaces, and cuts a long one", () => {
      expect(usageEventOf(run({ model: "  claude\tsonnet\n4  " }))!.model).toBe("claude sonnet 4");
      expect(usageEventOf(run({ model: x(500) }))!.model).toBe(x(USAGE_LIMITS.model));
      expect(usageEventOf(run({ model: `${x(USAGE_LIMITS.model - 1)} ${x(10)}` }))!.model).toBe(x(USAGE_LIMITS.model - 1));
    });

    it("keeps no model when there is none, or it is blank or not text", () => {
      for (const model of [undefined, "", "   ", "\n", 5 as unknown as string, null as unknown as string]) expect(usageEventOf(run({ model }))!.model).toBeNull();
    });

    it("names a usage charge with no sku 'unlabelled', as the billing page does, and cuts a long sku", () => {
      expect(usageEventOf(usage({ meter_sku: "" }))!.meter).toBe("unlabelled");
      expect(usageEventOf(usage({ meter_sku: "   " }))!.meter).toBe("unlabelled");
      expect(usageEventOf(usage({ meter_sku: x(200) }))!.meter).toBe(x(USAGE_LIMITS.meter));
      expect(usageEventOf(usage({ meter_sku: " kb search " }))!.meter).toBe("kb search");
    });
  });

  describe("what was counted", () => {
    it("keeps numbers from zero up and drops the rest, one at a time", () => {
      const ev = usageEventOf(run({
        quantities: {
          input_tokens: 5, zero: 0, fraction: 1.5, negative: -1, nan: Number.NaN, inf: Number.POSITIVE_INFINITY, text: "5" as unknown as number,
          nothing: null as unknown as number, huge: Number.MAX_SAFE_INTEGER + 2,
        },
      }))!;
      expect(ev.quantities).toEqual({ input_tokens: 5, zero: 0, fraction: 1.5 });
    });

    it("drops a name the ledger would refuse", () => {
      const ev = usageEventOf(run({ quantities: { Input: 1, "in-put": 2, "1x": 3, "": 4, ok_name: 5, [x(33)]: 6 } }))!;
      expect(ev.quantities).toEqual({ ok_name: 5 });
    });

    it("keeps the first eight valid ones, past any invalid ones", () => {
      const many = { bad: -1, ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`q${i}`, i])) };
      const ev = usageEventOf(run({ quantities: many }))!;
      expect(Object.keys(ev.quantities!)).toEqual(Array.from({ length: 8 }, (_, i) => `q${i}`));
    });

    it("has nothing counted when the host counted nothing", () => {
      expect(usageEventOf(run({ quantities: undefined }))!.quantities).toEqual({});
    });
  });

  describe("who it was for", () => {
    it("keeps text and leaves out what is missing, empty, blank or not text", () => {
      const ev = usageEventOf(run({ dimensions: { workspace_id: "w", agent_id: undefined, a: null, b: "", c: "  ", d: 5 as unknown as string, e: {} as unknown as string } }))!;
      expect(ev.dimensions).toEqual({ workspace_id: "w" });
    });

    it("trims a value, cuts a long one, and drops a name the ledger would refuse", () => {
      const ev = usageEventOf(run({ dimensions: { agent_id: `  ${x(300)}  `, Workspace: "w", ok_one: " v " } }))!;
      expect(ev.dimensions).toEqual({ agent_id: x(USAGE_LIMITS.dimension_value), ok_one: "v" });
    });

    it("keeps the first eight valid ones", () => {
      const many = { bad: "", ...Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`d${i}`, `v${i}`])) };
      expect(Object.keys(usageEventOf(run({ dimensions: many }))!.dimensions!)).toEqual(Array.from({ length: 8 }, (_, i) => `d${i}`));
    });
  });

  describe("the extra a usage charge carries", () => {
    it("is kept as the JSON it is, and a run has none", () => {
      expect(usageEventOf(usage({ ref: { a: 1, when: new Date("2026-01-02T03:04:05Z"), nope: undefined } }))!.ref).toEqual({ a: 1, when: "2026-01-02T03:04:05.000Z" });
      expect(usageEventOf(run())!.ref).toBeNull();
    });

    it("is dropped, and only it, when it is too big, a list, text, or cannot be written as JSON", () => {
      const cycle: Record<string, unknown> = {};
      cycle.self = cycle;
      const room = USAGE_LIMITS.ref_bytes - JSON.stringify({ s: "" }).length;
      for (const ref of [{ s: x(room + 1) }, [1, 2], "x", cycle, { n: 1n }, { toJSON: () => "text" }]) {
        const ev = usageEventOf(usage({ ref: ref as never }));
        expect(ev, JSON.stringify(Object.keys(ref as object))).not.toBeNull();
        expect(ev).toMatchObject({ ref: null, vendor_usd_micros: 0, meter: "kb_search_embed" });
      }
      expect(usageEventOf(usage({ ref: { s: x(room) } }))!.ref).toEqual({ s: x(room) });
    });
  });

  describe("whatever it is handed", () => {
    it("never throws, even for a description that cannot be read", () => {
      const hostile = new Proxy({}, { get: () => { throw new Error("boom"); }, ownKeys: () => { throw new Error("boom"); } });
      expect(usageEventOf({ ...run(), detail: hostile } as unknown as UsageRecord)).toBeNull();
      expect(usageEventOf({ ...run(), detail: { meter: meter(), quantities: hostile } } as unknown as UsageRecord)).toBeNull();
      expect(usageEventOf({ ...usage(), ref: hostile } as unknown as UsageRecord)).toMatchObject({ ref: null });
    });

    it("gives the ledger only events it will keep: for ten thousand records of random junk, it is nothing or an event prepareUsageEvent accepts", () => {
      const junk: unknown[] = [
        undefined, null, Number.NaN, Number.POSITIVE_INFINITY, -1, 0, 1, 1.5, 1e300, Number.MAX_SAFE_INTEGER, "", " ", "a", "A b", x(300), "\n", "é", "x\u0000y", {}, [], [1], { a: 1 }, 5n,
        new Date(), true, () => 1,
      ];
      const names = ["input_tokens", "Bad", "ok", "", "x".repeat(40), "a-b", "workspace_id", "q1", "q2", "q3"];
      let seed = 7;
      const rnd = () => {
        seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff;
        return seed / 0x7fffffff;
      };
      const pick = <T>(list: T[]): T => list[Math.floor(rnd() * list.length)]!;
      /** Mostly what a host would say, and now and then anything at all. */
      const mostly = (good: unknown) => (rnd() < 0.7 ? good : pick(junk));
      const bag = (good: unknown[]) => Object.fromEntries(Array.from({ length: Math.floor(rnd() * 12) }, () => [pick(names), rnd() < 0.5 ? pick(good) : pick(junk)]));
      const detail = () => ({
        model: mostly("claude-sonnet-4-6"), quantities: bag([1, 2.5, 1000]), dimensions: bag(["w1", "agent one", "x"]),
        meter: { vendor_usd: mostly(0.0009), cost_usd: mostly(0.001035), price_source: mostly("canonical"), rate_card: mostly("m@2026-01-01") },
      });
      let events = 0;
      for (let i = 0; i < 10_000; i++) {
        const record = (i % 2 === 0
          ? { kind: "run", account_id: "a", idempotency_key: "k", credits: 1, detail: detail() }
          : { kind: "usage", account_id: "a", idempotency_key: "k", credits: 1, meter_sku: mostly("kb_search_embed"), ref: mostly({ k: 1 }), detail: detail() }) as unknown as UsageRecord;
        const ev = usageEventOf(record);
        if (ev === null) continue;
        events += 1;
        expect(() => prepareUsageEvent(ev), JSON.stringify(ev)).not.toThrow();
      }
      // Enough of it is good that the property was tested on events and not only on nothing.
      expect(events).toBeGreaterThan(1_000);
    });
  });
});

describe("a charge the ledger cannot take", () => {
  // A ledger whose database is away: every query it is given fails, as a connection to a database that takes none does.
  const away = (() => {
    throw new Error('database "ledger" is not currently accepting connections');
  }) as unknown as LedgerDb;
  const charge = (): UsageRecord => ({ kind: "run", account_id: "a", idempotency_key: "r1", credits: 5 });

  it("is logged and dropped when the ledger is the one that bills, because a charge must never fail the product", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(createLedgerBilling({ db: away }).port.recordUsage(charge())).resolves.toBeUndefined();
    expect(warn).toHaveBeenCalledWith("[billing] recordUsage(run) failed:", expect.stringContaining("not currently accepting connections"));
    warn.mockRestore();
  });

  it("is thrown to a caller that has to know, which is what the shadow is: it cannot mirror what it is not told failed", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await expect(createLedgerBilling({ db: away, reportFailures: true }).port.recordUsage(charge())).rejects.toThrow(/not currently accepting connections/);
    expect(warn).not.toHaveBeenCalled();
    warn.mockRestore();
  });
});
