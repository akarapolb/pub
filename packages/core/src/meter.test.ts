/**
 * meterRun() is the single place every charge gets priced. These tests assert the money-discipline invariants its header
 * documents, and that a call with no model never falls through to a free price. They are relational (more tokens costs
 * more, a self-hosted model never scales with volume) and not written against dollar amounts, so they do not need
 * updating every time the price book is repriced.
 */
import { afterEach, describe, it, expect } from "vitest";
import { meterRun, usdToCredits, creditsToUsd } from "./meter.js";
import { resetModelPriceCatalog, setModelPriceCatalog, type ModelPrice } from "./prices.js";

// A real, currently-registered paid model — see model-prices.ts. If this
// ever gets removed from the registry, swap in any other real entry; the
// point of these tests is "some known paid model", not this specific one.
const REAL_MODEL = "claude-haiku-4-5-20251001";

describe("meterRun", () => {
  it("prices a known model at 'canonical' and charges more for more tokens", () => {
    const small = meterRun({ account_id: "t1", model_id: REAL_MODEL, input_tokens: 1_000, output_tokens: 100 });
    const large = meterRun({ account_id: "t1", model_id: REAL_MODEL, input_tokens: 1_000_000, output_tokens: 100_000 });
    expect(small.price_source).toBe("canonical");
    expect(large.price_source).toBe("canonical");
    expect(large.cost_credits).toBeGreaterThan(small.cost_credits);
    expect(large.vendor_usd).toBeGreaterThan(small.vendor_usd);
  });

  it("never returns free — even a trivial call floors at 1 credit", () => {
    const zero = meterRun({ account_id: "t1", model_id: REAL_MODEL, input_tokens: 0, output_tokens: 0 });
    expect(zero.cost_credits).toBeGreaterThanOrEqual(1);
  });

  it("applies a positive margin on top of vendor cost for a real model", () => {
    const r = meterRun({ account_id: "t1", model_id: REAL_MODEL, input_tokens: 1_000_000, output_tokens: 1_000_000 });
    expect(r.cost_usd).toBeGreaterThan(r.vendor_usd);
    expect(r.margin_usd).toBeCloseTo(r.cost_usd - r.vendor_usd, 10);
    expect(r.margin_pct).toBeGreaterThan(0);
  });

  it("falls back to price_source 'fallback' for an unregistered model_id, and never underprices it relative to a real model", () => {
    const unknown = meterRun({ account_id: "t1", model_id: "some-model-nobody-registered", input_tokens: 1_000_000, output_tokens: 1_000_000 });
    expect(unknown.price_source).toBe("fallback");
    expect(unknown.matched_model).toBe("__fallback__");
    expect(unknown.cost_credits).toBeGreaterThan(1);
  });

  // The exact bug this test exists to pin down: the "self-hosted" entry is
  // real, deliberate, and priced at $0/token for capacity tracking on a
  // genuinely self-hosted model — not a generic "no model given" default.
  // Any caller that reaches it without meaning to (e.g. defaulting model_id
  // to null/undefined) gets a bill that CANNOT scale with usage, no matter
  // how large. If this test ever fails because self-hosted stops being
  // free, that's fine — but if it fails because a *real* paid model
  // suddenly also floors at 1 regardless of scale, that's this exact bug
  // regressing somewhere else.
  it("self-hosted always floors at exactly 1 credit, independent of token count — the netting bug's root cause", () => {
    const modest = meterRun({ account_id: "t1", model_id: "self-hosted", input_tokens: 1_000, output_tokens: 100 });
    const huge   = meterRun({ account_id: "t1", model_id: "self-hosted", input_tokens: 50_000_000, output_tokens: 50_000_000 });
    expect(modest.cost_credits).toBe(1);
    expect(huge.cost_credits).toBe(1);
    expect(huge.vendor_usd).toBe(0);
  });

  it("honors an account override price over the canonical registry when one is returned", () => {
    const overridden = meterRun(
      { account_id: "t1", model_id: REAL_MODEL, input_tokens: 1_000_000, output_tokens: 1_000_000 },
      () => ({
        model_id: "custom-negotiated-rate",
        vendor: "anthropic",
        family: "claude",
        label: "negotiated",
        input_cost_per_m_usd: 0.01,
        output_cost_per_m_usd: 0.01,
        cache_read_cost_per_m_usd: 0,
        cache_write_cost_per_m_usd: 0,
        effective_at: "2020-01-01",
        superseded_at: null,
      }),
    );
    expect(overridden.price_source).toBe("account_override");
    expect(overridden.matched_model).toBe("custom-negotiated-rate");
  });

  it("ignores an override lookup that returns null and falls through to canonical", () => {
    const r = meterRun({ account_id: "t1", model_id: REAL_MODEL, input_tokens: 1_000, output_tokens: 100 }, () => null);
    expect(r.price_source).toBe("canonical");
  });

  it("clamps negative token counts to zero rather than producing a negative bill", () => {
    const r = meterRun({ account_id: "t1", model_id: REAL_MODEL, input_tokens: -100, output_tokens: -100 });
    expect(r.cost_credits).toBeGreaterThanOrEqual(1);
    expect(r.vendor_usd).toBeGreaterThanOrEqual(0);
  });

  it("prices embedding models as canonical without requiring output tokens", () => {
    const r = meterRun({ account_id: "t1", model_id: "text-embedding-3-small", input_tokens: 10_000, output_tokens: 0 });
    expect(r.price_source).toBe("canonical");
    expect(r.matched_model).toBe("text-embedding-3-small");
    expect(r.vendor).toBe("openai");
    expect(r.vendor_usd).toBeCloseTo(0.0002, 6);
    expect(r.cost_credits).toBeGreaterThanOrEqual(1);
  });

  // The book is swapped for one these tests control, so they say nothing about today's rates.
  describe("rate_card, the version of the rates a price came from", () => {
    const at = (iso: string) => new Date(iso);
    const row = (model_id: string, effective_at: string, superseded_at: string | null, per_m: number): ModelPrice => ({
      model_id, vendor: "anthropic", family: "test", label: model_id,
      input_cost_per_m_usd: per_m, output_cost_per_m_usd: per_m, cache_read_cost_per_m_usd: 0, cache_write_cost_per_m_usd: 0,
      effective_at, superseded_at,
    });
    afterEach(() => resetModelPriceCatalog());

    it("names the price-book row that priced it, as model@effective_at", () => {
      setModelPriceCatalog([row("m-1", "2026-04-01", null, 3)]);
      const r = meterRun({ account_id: "t1", model_id: "m-1", input_tokens: 1_000, output_tokens: 100, at: at("2026-06-01T00:00:00Z") });
      expect(r.price_source).toBe("canonical");
      expect(r.rate_card).toBe("m-1@2026-04-01");
    });

    it("names the row that was in force when the run happened, not the one in force now", () => {
      setModelPriceCatalog([row("m-1", "2025-09-01", "2026-04-01", 12), row("m-1", "2026-04-01", null, 5)]);
      const input = { account_id: "t1", model_id: "m-1", input_tokens: 1_000_000, output_tokens: 0 };
      const before = meterRun({ ...input, at: at("2026-01-01T00:00:00Z") });
      const after = meterRun({ ...input, at: at("2026-06-01T00:00:00Z") });
      expect([before.rate_card, after.rate_card]).toEqual(["m-1@2025-09-01", "m-1@2026-04-01"]);
      expect([before.vendor_usd, after.vendor_usd]).toEqual([12, 5]);
    });

    it("tells two versions of one model's rates apart even when the model is the same", () => {
      setModelPriceCatalog([row("m-1", "2025-09-01", "2026-04-01", 12), row("m-1", "2026-04-01", null, 5)]);
      const a = meterRun({ account_id: "t1", model_id: "m-1", input_tokens: 1, output_tokens: 1, at: at("2026-01-01T00:00:00Z") });
      const b = meterRun({ account_id: "t1", model_id: "m-1", input_tokens: 1, output_tokens: 1, at: at("2026-06-01T00:00:00Z") });
      expect(a.matched_model).toBe(b.matched_model);
      expect(a.rate_card).not.toBe(b.rate_card);
    });

    it("says it was the fallback when the model is not in the book, whatever model was asked for", () => {
      setModelPriceCatalog([row("m-1", "2026-04-01", null, 3)]);
      const r = meterRun({ account_id: "t1", model_id: "some-model-nobody-registered", input_tokens: 1_000, output_tokens: 100 });
      expect(r.price_source).toBe("fallback");
      expect(r.matched_model).toBe("__fallback__");
      expect(r.rate_card).toBe("__fallback__@2025-01-01");
    });

    it("names the override's own row when an account has one", () => {
      const r = meterRun(
        { account_id: "t1", model_id: REAL_MODEL, input_tokens: 1_000, output_tokens: 100 },
        () => row("custom-negotiated-rate", "2020-01-01", null, 0.01),
      );
      expect(r.price_source).toBe("account_override");
      expect(r.rate_card).toBe("custom-negotiated-rate@2020-01-01");
    });

    it("is the same for the same call, so two places that price it agree on it", () => {
      const input = { account_id: "t1", model_id: REAL_MODEL, input_tokens: 123, output_tokens: 45, at: at("2026-06-01T00:00:00Z") };
      expect(meterRun(input).rate_card).toBe(meterRun({ ...input, account_id: "t2" }).rate_card);
    });
  });
});

describe("usdToCredits / creditsToUsd", () => {
  it("round-trips approximately (credits are integers, so exact equality isn't guaranteed)", () => {
    const usd = 12.3456;
    const credits = usdToCredits(usd);
    const backToUsd = creditsToUsd(credits);
    expect(backToUsd).toBeGreaterThanOrEqual(usd - 0.01);
  });

  it("never returns negative credits or dollars for negative input", () => {
    expect(usdToCredits(-5)).toBe(0);
    expect(creditsToUsd(-5)).toBe(0);
  });
});
