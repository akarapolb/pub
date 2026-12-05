import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it } from "vitest";
import { meterRun } from "./meter.js";
import { lookupModelPrice, parseModelPrices, resetModelPriceCatalog, setModelPriceCatalog } from "./prices.js";

const example = (): unknown => JSON.parse(readFileSync(new URL("../../../examples/prices.json", import.meta.url), "utf8"));

afterEach(() => resetModelPriceCatalog());

describe("parseModelPrices", () => {
  it("accepts the example price book and fills in what a row leaves out", () => {
    const rows = parseModelPrices(example());
    expect(rows).toHaveLength(3);
    expect(rows[1]).toMatchObject({ model_id: "acme-small", family: "acme", cache_read_cost_per_m_usd: 0, cache_write_cost_per_m_usd: 0, superseded_at: null });
    expect(rows[2]).toMatchObject({ superseded_at: "2026-01-01" });
  });

  it("prices a call from the book that was loaded, at the rate in force on the day", () => {
    setModelPriceCatalog(parseModelPrices(example()));
    const call = { account_id: "a", model_id: "acme-small", input_tokens: 1_000_000, output_tokens: 0 };
    expect(meterRun({ ...call, at: new Date("2026-03-01T00:00:00Z") }).vendor_usd).toBeCloseTo(0.25, 10);
    expect(meterRun({ ...call, at: new Date("2025-09-01T00:00:00Z") }).vendor_usd).toBeCloseTo(0.5, 10);
    expect(lookupModelPrice("acme-large")?.label).toBe("Acme Large");
    expect(meterRun({ ...call, model_id: "unheard-of" }).price_source).toBe("fallback");
  });

  it("lists every problem, and says where", () => {
    expect(() =>
      parseModelPrices([
        { model_id: "", input_cost_per_m_usd: -1, output_cost_per_m_usd: 1, effective_at: "2026-01-01" },
        { model_id: "m", input_cost_per_m_usd: 1, output_cost_per_m_usd: 1, effective_at: "last tuesday" },
        { model_id: "n", input_cost_per_m_usd: 1, output_cost_per_m_usd: 1, effective_at: "2026-02-01", superseded_at: "2026-01-01" },
      ]),
    ).toThrow(/prices\[0\]\.model_id[\s\S]*prices\[0\]\.input_cost_per_m_usd[\s\S]*prices\[1\]\.effective_at[\s\S]*prices\[2\]\.superseded_at/);
  });

  it("refuses an empty book, which would send every call to the fallback price", () => {
    expect(() => parseModelPrices([])).toThrow(/non-empty/);
    expect(() => parseModelPrices("nope")).toThrow(/non-empty/);
  });
});
