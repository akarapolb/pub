import { describe, expect, it } from "vitest";
import { InvalidUsageEvent, USAGE_LIMITS, prepareUsageEvent, tidyText, type UsageEventInput } from "./usage-event.js";

const base = (over: Partial<UsageEventInput> = {}): UsageEventInput => ({
  meter: "run", price_source: "canonical", vendor_usd_micros: 1_000, price_usd_micros: 1_150, ...over,
});
const refused = (e: unknown, why: RegExp) => {
  expect(() => prepareUsageEvent(e as UsageEventInput)).toThrow(InvalidUsageEvent);
  expect(() => prepareUsageEvent(e as UsageEventInput)).toThrow(why);
};
const x = (n: number) => "x".repeat(n);

describe("tidyText", () => {
  it("turns control characters into spaces, trims the ends, and cuts what is long, trimming again where it was cut", () => {
    expect(tidyText("  claude\tsonnet\n4  ", 128)).toBe("claude sonnet 4");
    expect(tidyText("abcdef", 3)).toBe("abc");
    expect(tidyText(`${"x".repeat(9)} ${"y".repeat(5)}`, 10)).toBe("x".repeat(9));
    expect(tidyText("a\u0000b\u001fc\u007fd", 10)).toBe("a b c d");
  });

  it("is nothing for what is not text, or is nothing once tidied", () => {
    for (const v of [undefined, null, 5, {}, [], true, 5n]) expect(tidyText(v, 10)).toBeNull();
    for (const v of ["", " ", "\n\t", "\u0000"]) expect(tidyText(v, 10)).toBeNull();
  });

  it("starts from the first character that is not space, so a cut is never nothing but space", () => {
    expect(tidyText("          x", 5)).toBe("x");
    expect(tidyText("x          y", 5)).toBe("x");
  });

  it("only ever gives what the ledger will keep, for ten thousand strings of every kind", () => {
    let seed = 5;
    const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) / 0x7fffffff);
    const alphabet = ["a", "Z", " ", "\n", "\t", "\u0000", "\u001f", "\u007f", "é", "ก", "-", "#"];
    for (let i = 0; i < 10_000; i++) {
      const text = Array.from({ length: Math.floor(rnd() * 40) }, () => alphabet[Math.floor(rnd() * alphabet.length)]).join("");
      const max = 1 + Math.floor(rnd() * 30);
      const out = tidyText(text, max);
      if (out === null) continue;
      expect(out.length).toBeLessThanOrEqual(max);
      expect(() => prepareUsageEvent({ meter: out.slice(0, 64), price_source: "p", vendor_usd_micros: 0, price_usd_micros: 0, model: out.slice(0, 128) }), JSON.stringify(text)).not.toThrow();
    }
  });
});

describe("prepareUsageEvent", () => {
  describe("what it keeps", () => {
    it("puts a whole event in the form it is stored in", () => {
      const ev = prepareUsageEvent({
        meter: "kb_search_embed", model: "text-embedding-3-small", rate_card: "text-embedding-3-small@2026-05-03", price_source: "canonical",
        vendor_usd_micros: 20, price_usd_micros: 23, quantities: { input_tokens: 1000 }, dimensions: { workspace_id: "w1" }, ref: { collection: "docs" },
      });
      expect(ev).toEqual({
        meter: "kb_search_embed", model: "text-embedding-3-small", rate_card: "text-embedding-3-small@2026-05-03", price_source: "canonical",
        vendor_usd_micros: 20, price_usd_micros: 23, quantities: { input_tokens: 1000 }, dimensions: { workspace_id: "w1" }, ref: { collection: "docs" },
      });
    });

    it("fills what is left out: no model, no rate card, nothing counted, nobody, no ref", () => {
      expect(prepareUsageEvent(base())).toEqual({
        meter: "run", model: null, rate_card: null, price_source: "canonical", vendor_usd_micros: 1_000, price_usd_micros: 1_150,
        quantities: {}, dimensions: {}, ref: null,
      });
    });

    it("treats null like left out for the optional fields", () => {
      const ev = prepareUsageEvent(base({ model: null, rate_card: null, ref: null }));
      expect([ev.model, ev.rate_card, ev.ref]).toEqual([null, null, null]);
    });

    it("keeps nothing of the caller's objects: changing them afterwards changes nothing", () => {
      const input = base({ quantities: { input_tokens: 5 }, dimensions: { agent_id: "a" }, ref: { n: { deep: 1 } } });
      const ev = prepareUsageEvent(input);
      input.quantities!.input_tokens = 999;
      input.dimensions!.agent_id = "other";
      (input.ref as { n: { deep: number } }).n.deep = 2;
      expect(ev.quantities).toEqual({ input_tokens: 5 });
      expect(ev.dimensions).toEqual({ agent_id: "a" });
      expect(ev.ref).toEqual({ n: { deep: 1 } });
    });

    it("stores a ref as the JSON it is: what JSON drops is dropped, a date is its ISO text", () => {
      const ev = prepareUsageEvent(base({ ref: { a: undefined, b: 1, when: new Date("2026-01-02T03:04:05Z"), f: () => 1 } as never }));
      expect(ev.ref).toEqual({ b: 1, when: "2026-01-02T03:04:05.000Z" });
    });
  });

  describe("money", () => {
    it("takes whole micro-dollars from 0 up to the largest a number can hold exactly", () => {
      expect(prepareUsageEvent(base({ vendor_usd_micros: 0, price_usd_micros: 0 })).price_usd_micros).toBe(0);
      expect(prepareUsageEvent(base({ vendor_usd_micros: Number.MAX_SAFE_INTEGER, price_usd_micros: Number.MAX_SAFE_INTEGER })).vendor_usd_micros).toBe(Number.MAX_SAFE_INTEGER);
    });

    it.each([
      ["negative", -1], ["a fraction", 1.5], ["not a number", Number.NaN], ["infinite", Number.POSITIVE_INFINITY], ["too large to be exact", Number.MAX_SAFE_INTEGER + 2],
      ["text", "5"], ["a bigint", 5n], ["missing", undefined], ["null", null],
    ])("refuses a vendor cost that is %s", (_, value) => {
      refused(base({ vendor_usd_micros: value as number }), /vendor_usd_micros must be a whole number of micro-dollars/);
    });

    it.each([["negative", -1], ["a fraction", 0.1], ["not a number", Number.NaN], ["text", "1"], ["missing", undefined]])("refuses a price that is %s", (_, value) => {
      refused(base({ price_usd_micros: value as number }), /price_usd_micros must be a whole number of micro-dollars/);
    });

    it("lets the price sit below the vendor's cost: a loss is a margin below zero, not an invalid event", () => {
      expect(prepareUsageEvent(base({ vendor_usd_micros: 500, price_usd_micros: 100 }))).toMatchObject({ vendor_usd_micros: 500, price_usd_micros: 100 });
    });
  });

  describe("text", () => {
    const fields = [["meter", USAGE_LIMITS.meter], ["model", USAGE_LIMITS.model], ["rate_card", USAGE_LIMITS.rate_card], ["price_source", USAGE_LIMITS.price_source]] as const;

    it.each(fields)("takes %s up to its longest and refuses one character more", (field, max) => {
      expect(prepareUsageEvent(base({ [field]: x(max) }))[field]).toBe(x(max));
      refused(base({ [field]: x(max + 1) }), new RegExp(`${field} must be 1 to ${max} characters`));
    });

    it.each(fields)("refuses an empty %s, and text that is not text", (field) => {
      refused(base({ [field]: "" }), new RegExp(`${field} must be 1 to`));
      refused(base({ [field]: 5 }), new RegExp(`${field} must be text`));
      refused(base({ [field]: {} }), new RegExp(`${field} must be text`));
    });

    it.each(fields)("refuses a %s with a control character or a space at either end", (field) => {
      for (const bad of ["a\nb", "a\tb", "a\u0000b", "a\u007fb", " a", "a ", " a"]) refused(base({ [field]: bad }), new RegExp(`${field} must have no control characters`));
    });

    it("refuses every control character of ASCII, wherever it sits, and takes a space between words", () => {
      for (const code of [...Array(32).keys(), 127]) refused(base({ meter: `a${String.fromCharCode(code)}b` }), /must have no control characters/);
      expect(prepareUsageEvent(base({ meter: "a b" })).meter).toBe("a b");
    });

    it("takes a space inside and any ordinary character, including other scripts", () => {
      expect(prepareUsageEvent(base({ meter: "kb search ✓", model: "โมเดล-1" }))).toMatchObject({ meter: "kb search ✓", model: "โมเดล-1" });
    });

    it("tells a missing model (null) from an empty one, which it refuses", () => {
      expect(prepareUsageEvent(base({ model: undefined })).model).toBeNull();
      refused(base({ model: "" }), /model must be 1 to/);
    });
  });

  describe("quantities", () => {
    it("takes numbers from 0 up, whole or not", () => {
      expect(prepareUsageEvent(base({ quantities: { input_tokens: 0, minutes: 1.5, big: Number.MAX_SAFE_INTEGER } })).quantities).toEqual({ input_tokens: 0, minutes: 1.5, big: Number.MAX_SAFE_INTEGER });
    });

    it.each([["negative", -1], ["not a number", Number.NaN], ["infinite", Number.POSITIVE_INFINITY], ["too large", Number.MAX_SAFE_INTEGER + 2], ["text", "5"], ["null", null]])("refuses a quantity that is %s", (_, v) => {
      refused(base({ quantities: { input_tokens: v as number } }), /quantities\.input_tokens must be a number from 0 to/);
    });

    it("takes at most eight, and refuses a ninth", () => {
      const eight = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`q${i}`, i]));
      expect(Object.keys(prepareUsageEvent(base({ quantities: eight })).quantities)).toHaveLength(8);
      refused(base({ quantities: { ...eight, q8: 8 } }), /quantities may have at most 8 keys, got 9/);
    });

    it.each(["Input", "1x", "in-put", "in put", "", "_x", "__proto__", x(USAGE_LIMITS.key_length + 1)])("refuses the key %j", (k) => {
      refused(base({ quantities: { [k]: 1 } }), /quantities key/);
    });

    it("takes a key as long as the limit", () => {
      const key = x(USAGE_LIMITS.key_length);
      expect(prepareUsageEvent(base({ quantities: { [key]: 1 } })).quantities).toEqual({ [key]: 1 });
    });

    it.each([[[1, 2]], ["x"], [5]])("refuses quantities that are %j and not an object", (v) => {
      refused(base({ quantities: v as never }), /quantities must be an object/);
    });
  });

  describe("dimensions", () => {
    it("takes text values up to the limit, and refuses one more character, an empty one, or one that is not text", () => {
      expect(prepareUsageEvent(base({ dimensions: { agent_id: x(USAGE_LIMITS.dimension_value) } })).dimensions.agent_id).toHaveLength(USAGE_LIMITS.dimension_value);
      refused(base({ dimensions: { agent_id: x(USAGE_LIMITS.dimension_value + 1) } }), /dimensions\.agent_id must be 1 to 128/);
      refused(base({ dimensions: { agent_id: "" } }), /dimensions\.agent_id must be 1 to/);
      refused(base({ dimensions: { agent_id: 5 as never } }), /dimensions\.agent_id must be text/);
      refused(base({ dimensions: { agent_id: " a" } }), /dimensions\.agent_id must have no control/);
    });

    it("takes at most eight keys of lowercase words", () => {
      const eight = Object.fromEntries(Array.from({ length: 8 }, (_, i) => [`d${i}`, "v"]));
      expect(Object.keys(prepareUsageEvent(base({ dimensions: eight })).dimensions)).toHaveLength(8);
      refused(base({ dimensions: { ...eight, d8: "v" } }), /dimensions may have at most 8 keys, got 9/);
      refused(base({ dimensions: { Workspace: "w" } }), /dimensions key "Workspace"/);
    });

    it("refuses dimensions that are a list or a string", () => {
      refused(base({ dimensions: ["a"] as never }), /dimensions must be an object/);
      refused(base({ dimensions: "a" as never }), /dimensions must be an object/);
    });
  });

  describe("ref", () => {
    it("takes JSON up to the byte limit, counted in bytes and not characters, and refuses one byte more", () => {
      const room = USAGE_LIMITS.ref_bytes - JSON.stringify({ s: "" }).length;
      expect(prepareUsageEvent(base({ ref: { s: x(room) } })).ref).toEqual({ s: x(room) });
      refused(base({ ref: { s: x(room + 1) } }), /ref must be an object of at most 2048 bytes/);
      // "é" is one character and two bytes.
      const half = Math.floor(room / 2);
      expect(prepareUsageEvent(base({ ref: { s: "é".repeat(half) } })).ref).toEqual({ s: "é".repeat(half) });
      refused(base({ ref: { s: "é".repeat(half + 1) } }), /ref must be an object of at most 2048 bytes/);
    });

    it.each([["a list", [1]], ["text", "x"], ["a number", 5]])("refuses a ref that is %s", (_, v) => {
      refused(base({ ref: v as never }), /ref must be an object/);
    });

    it("refuses what cannot be written as JSON: a cycle, a bigint, a toJSON that is not an object", () => {
      const cycle: Record<string, unknown> = {};
      cycle.self = cycle;
      refused(base({ ref: cycle }), /ref must be JSON/);
      refused(base({ ref: { n: 1n } as never }), /ref must be JSON/);
      refused(base({ ref: { toJSON: () => "text" } as never }), /ref must be an object/);
    });

    it("keeps an empty ref as an empty object, which is not the same as none", () => {
      expect(prepareUsageEvent(base({ ref: {} })).ref).toEqual({});
    });
  });

  describe("the event as a whole", () => {
    it.each([[null], [undefined], ["x"], [5], [[1]]])("refuses %j as an event", (v) => {
      refused(v, /a usage event must be an object/);
    });

    it("says what is wrong, and with which field", () => {
      refused({ meter: "run", price_source: "canonical", vendor_usd_micros: 1, price_usd_micros: -1 }, /price_usd_micros must be a whole number of micro-dollars, 0 or more, got -1/);
    });
  });
});
