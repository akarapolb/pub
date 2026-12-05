/**
 * The price book is swappable: a server loads its own into the meter with setModelPriceCatalog(). These tests pin down
 * that the meter really bills from whatever was loaded, including a model the seed never listed, and the price that was
 * current on a past date.
 */
import { afterEach, describe, it, expect } from "vitest";
import { meterRun } from "./meter.js";
import {
  MODEL_PRICES,
  currentModelPrices,
  lookupModelPrice,
  resetModelPriceCatalog,
  setModelPriceCatalog,
  type ModelPrice,
} from "./prices.js";

const row = (over: Partial<ModelPrice>): ModelPrice => ({
  model_id: "test-model",
  vendor: "openai",
  family: "test",
  label: "Test model",
  input_cost_per_m_usd: 1,
  output_cost_per_m_usd: 2,
  cache_read_cost_per_m_usd: 0,
  cache_write_cost_per_m_usd: 0,
  effective_at: "2026-01-01T00:00:00.000Z",
  superseded_at: null,
  ...over,
});

afterEach(() => resetModelPriceCatalog());

describe("model price catalog", () => {
  it("starts as the code seed", () => {
    expect(currentModelPrices().length).toBe(MODEL_PRICES.filter((p) => p.superseded_at === null).length);
  });

  it("bills a model the seed never had once it is loaded", () => {
    expect(meterRun({ account_id: "t", model_id: "o1", input_tokens: 1_000_000, output_tokens: 0 }).price_source).toBe("fallback");
    setModelPriceCatalog([...MODEL_PRICES, row({ model_id: "o1", input_cost_per_m_usd: 15, output_cost_per_m_usd: 60 })]);
    const r = meterRun({ account_id: "t", model_id: "o1", input_tokens: 1_000_000, output_tokens: 0 });
    expect(r.price_source).toBe("canonical");
    expect(r.vendor_usd).toBeCloseTo(15, 10);
  });

  it("prices a past date at the price current on that date", () => {
    setModelPriceCatalog([
      row({ input_cost_per_m_usd: 2, effective_at: "2026-01-01T00:00:00.000Z", superseded_at: "2026-06-01T00:00:00.000Z" }),
      row({ input_cost_per_m_usd: 1, effective_at: "2026-06-01T00:00:00.000Z" }),
    ]);
    expect(lookupModelPrice("test-model", new Date("2026-03-01"))?.input_cost_per_m_usd).toBe(2);
    expect(lookupModelPrice("test-model", new Date("2026-07-01"))?.input_cost_per_m_usd).toBe(1);
    expect(currentModelPrices().map((p) => p.input_cost_per_m_usd)).toEqual([1]);
  });

  it("refuses an empty catalog rather than billing everything at the fallback", () => {
    expect(() => setModelPriceCatalog([])).toThrow();
    expect(currentModelPrices().length).toBeGreaterThan(0);
  });
});
