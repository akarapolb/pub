/**
 * The price book: what each model costs the vendor, in USD per million tokens, at the vendor's billable rate. The meter
 * adds the margin on top and converts to credits (meter.ts).
 *
 * MODEL_PRICES below is the seed, and the book the meter uses until it is given another with setModelPriceCatalog. A server
 * loads its own from a file at boot (docs/configuration.md). A catalog that is set replaces the seed; it does not add to it.
 *
 * effective_at / superseded_at: a charge is priced at the row that was current on the day of the call, so a call recorded
 * late, or looked at again later, costs what it did. A catalog can carry current and superseded rows side by side.
 */

/** Who sells the model. Free text: the seed uses anthropic, openai, google, meta, mistral, xai, kimi and self_hosted. */
export type ModelVendor = string;

export interface ModelPrice {
  /** The exact model id the caller reports. */
  model_id:                       string;
  vendor:                         ModelVendor;
  /** Family slug for grouping — e.g. "claude" / "gpt" / "gemini". */
  family:                         string;
  /** Operator-friendly label for UI surfaces. */
  label:                          string;
  /** Wholesale USD per 1M *input* tokens. */
  input_cost_per_m_usd:           number;
  /** Wholesale USD per 1M *output* tokens. */
  output_cost_per_m_usd:          number;
  /**
   * Wholesale USD per 1M *cache-read* tokens (Anthropic prompt caching reads
   * at 10% of input cost; OpenAI's caching is similarly discounted). 0 if
   * the model doesn't support cache reads.
   */
  cache_read_cost_per_m_usd:      number;
  /**
   * Wholesale USD per 1M *cache-write* tokens (Anthropic charges 1.25× input
   * to write to cache; the savings come from subsequent reads). 0 if the
   * model doesn't support cache writes.
   */
  cache_write_cost_per_m_usd:     number;
  /** ISO date — when this price became effective. */
  effective_at:                   string;
  /** ISO date or null — when this price stopped being current. */
  superseded_at:                  string | null;
  /** Free-form notes (deprecation reason, vendor link, etc.). */
  notes?:                         string;
}

/**
 * The seed price table. Sorted by vendor → family → tier (frontier → cheap)
 * for human readability. Prices are the vendors' published rates and they move:
 * check them before relying on the seed for real billing.
 *
 * Last sync: 2026-05-03 (vendor docs as of this date).
 */
export const MODEL_PRICES: ModelPrice[] = [
  // ─── Anthropic — claude family ─────────────────────────────────────────
  {
    model_id:                  "claude-opus-4-6",
    vendor:                    "anthropic",
    family:                    "claude",
    label:                     "Claude Opus 4.6",
    input_cost_per_m_usd:      5.00,
    output_cost_per_m_usd:     25.00,
    cache_read_cost_per_m_usd:  0.50,   // 10% of input
    cache_write_cost_per_m_usd: 6.25,  // 1.25× input
    effective_at:              "2026-05-03",
    superseded_at:             null,
    notes:                     "Repriced 2026-05 — vendor cut wholesale by ~66% across all components.",
  },
  {
    model_id:                  "claude-opus-4-0",
    vendor:                    "anthropic",
    family:                    "claude",
    label:                     "Claude Opus 4",
    input_cost_per_m_usd:      12.00,
    output_cost_per_m_usd:     60.00,
    cache_read_cost_per_m_usd:  1.20,
    cache_write_cost_per_m_usd: 15.00,
    effective_at:              "2025-09-01",
    superseded_at:             "2026-04-01",
    notes:                     "Superseded by Claude Opus 4.6.",
  },
  {
    model_id:                  "claude-sonnet-4-6",
    vendor:                    "anthropic",
    family:                    "claude",
    label:                     "Claude Sonnet 4.6",
    input_cost_per_m_usd:       3.00,
    output_cost_per_m_usd:     15.00,
    cache_read_cost_per_m_usd:  0.30,
    cache_write_cost_per_m_usd: 3.75,
    effective_at:              "2026-04-01",
    superseded_at:             null,
  },
  {
    model_id:                  "claude-sonnet-4-5",
    vendor:                    "anthropic",
    family:                    "claude",
    label:                     "Claude Sonnet 4.5",
    input_cost_per_m_usd:       3.00,
    output_cost_per_m_usd:     15.00,
    cache_read_cost_per_m_usd:  0.30,
    cache_write_cost_per_m_usd: 3.75,
    effective_at:              "2025-12-01",
    superseded_at:             null,   // still current alongside 4.6 for some workloads
  },
  {
    model_id:                  "claude-haiku-4-5-20251001",
    vendor:                    "anthropic",
    family:                    "claude",
    label:                     "Claude Haiku 4.5",
    input_cost_per_m_usd:       1.00,
    output_cost_per_m_usd:      5.00,
    cache_read_cost_per_m_usd:  0.10,
    cache_write_cost_per_m_usd: 1.25,
    effective_at:              "2026-05-03",
    superseded_at:             null,
    notes:                     "Repriced 2026-05 — vendor raised wholesale 4× from launch rates.",
  },

  // ─── OpenAI — gpt family ────────────────────────────────────────────────
  {
    model_id:                  "gpt-5",
    vendor:                    "openai",
    family:                    "gpt",
    label:                     "GPT-5",
    input_cost_per_m_usd:      1.25,
    output_cost_per_m_usd:     10.00,
    cache_read_cost_per_m_usd:  0.125,   // OpenAI caching ≈ 25% of input
    cache_write_cost_per_m_usd: 0,      // OpenAI doesn't charge for cache writes
    effective_at:              "2026-05-03",
    superseded_at:             null,
    notes:                     "Repriced 2026-05 — actual GPT-5 launch pricing (was projected at $10/$30).",
  },
  {
    model_id:                  "gpt-5-mini",
    vendor:                    "openai",
    family:                    "gpt",
    label:                     "GPT-5 Mini",
    input_cost_per_m_usd:       0.25,
    output_cost_per_m_usd:      2.00,
    cache_read_cost_per_m_usd:  0.025,
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2026-05-03",
    superseded_at:             null,
    notes:                     "Repriced 2026-05 — actual GPT-5 mini launch pricing (was projected at $2/$8).",
  },
  {
    model_id:                  "gpt-4o",
    vendor:                    "openai",
    family:                    "gpt",
    label:                     "GPT-4o",
    input_cost_per_m_usd:       2.50,
    output_cost_per_m_usd:     10.00,
    cache_read_cost_per_m_usd:  1.25,
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2024-10-01",
    superseded_at:             null,
  },
  {
    model_id:                  "gpt-4o-mini",
    vendor:                    "openai",
    family:                    "gpt",
    label:                     "GPT-4o Mini",
    input_cost_per_m_usd:       0.15,
    output_cost_per_m_usd:      0.60,
    cache_read_cost_per_m_usd:  0.075,
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2024-07-01",
    superseded_at:             null,
  },

  // ─── OpenAI — embeddings ──────────────────────────────────────────────
  {
    model_id:                  "text-embedding-3-small",
    vendor:                    "openai",
    family:                    "embedding",
    label:                     "Text Embedding 3 Small",
    input_cost_per_m_usd:       0.02,
    output_cost_per_m_usd:      0,
    cache_read_cost_per_m_usd:  0,
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2024-01-25",
    superseded_at:             null,
    notes:                     "OpenAI 1536-dim embedding model ($0.02/1M tokens). Used by kbStore.",
  },
  {
    model_id:                  "text-embedding-3-large",
    vendor:                    "openai",
    family:                    "embedding",
    label:                     "Text Embedding 3 Large",
    input_cost_per_m_usd:       0.13,
    output_cost_per_m_usd:      0,
    cache_read_cost_per_m_usd:  0,
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2024-01-25",
    superseded_at:             null,
    notes:                     "OpenAI 3072-dim embedding model ($0.13/1M tokens).",
  },
  {
    model_id:                  "text-embedding-ada-002",
    vendor:                    "openai",
    family:                    "embedding",
    label:                     "Ada v2 Embedding",
    input_cost_per_m_usd:       0.10,
    output_cost_per_m_usd:      0,
    cache_read_cost_per_m_usd:  0,
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2022-12-01",
    superseded_at:             null,
  },

  // ─── Google — gemini family ─────────────────────────────────────────────
  {
    model_id:                  "gemini-2.5-pro",
    vendor:                    "google",
    family:                    "gemini",
    label:                     "Gemini 2.5 Pro",
    input_cost_per_m_usd:       1.25,
    output_cost_per_m_usd:     10.00,
    cache_read_cost_per_m_usd:  0.125, // Google "implicit caching" ≈ 25% of input
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2026-05-03",
    superseded_at:             null,
    notes:                     "Repriced 2026-05 — Google halved input + cache_read; output unchanged.",
  },
  {
    model_id:                  "gemini-2.5-flash",
    vendor:                    "google",
    family:                    "gemini",
    label:                     "Gemini 2.5 Flash",
    input_cost_per_m_usd:       0.30,
    output_cost_per_m_usd:      2.50,
    cache_read_cost_per_m_usd:  0.03,
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2026-05-03",
    superseded_at:             null,
    notes:                     "Repriced 2026-05 — cache_read dropped to 10% of input (was ~25%).",
  },

  // ─── xAI — grok family ──────────────────────────────────────────────────
  {
    model_id:                  "grok-4",
    vendor:                    "xai",
    family:                    "grok",
    label:                     "Grok 4",
    input_cost_per_m_usd:       3.00,
    output_cost_per_m_usd:     15.00,
    cache_read_cost_per_m_usd:  0.75,
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2025-07-01",
    superseded_at:             null,
  },

  // ─── Mistral — mistral family ───────────────────────────────────────────
  {
    model_id:                  "mistral-large-latest",
    vendor:                    "mistral",
    family:                    "mistral",
    label:                     "Mistral Large",
    input_cost_per_m_usd:       2.00,
    output_cost_per_m_usd:      6.00,
    cache_read_cost_per_m_usd:  0,
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2025-01-01",
    superseded_at:             null,
  },

  // ─── Kimi / Moonshot AI ─────────────────────────────────────────────────
  //
  // Added 2026-07-17 after every Kimi run priced via FALLBACK_MODEL_PRICE
  // (Sonnet rates — 1.5-15x the real cost) and raised a spurious
  // model_price_missing finding every turn, since no Kimi row existed.
  //
  // 2026-10-01 — moonshot-v1-* removed outright: deprecated, no longer
  // functional against the live API, nothing left to reconcile against.
  // kimi-k2-0711-preview/kimi-latest are kept but superseded, in case a
  // stale AgentSpec.identity.model override still references them.
  // kimi-k3/kimi-k2.7-code/kimi-k2.6 are the current frontier/general/cheap
  // tiers (agent.py MODEL_CLASS_MAP + apps/web/src/lib/ai-providers-ui.ts).
  // Wholesale USD/1M from platform.kimi.ai/docs/pricing/chat.
  {
    model_id:                  "kimi-k2-0711-preview",
    vendor:                    "kimi",
    family:                    "kimi",
    label:                     "Kimi K2 (0711 preview)",
    input_cost_per_m_usd:       0.55,
    output_cost_per_m_usd:      2.20,
    cache_read_cost_per_m_usd:  0.15,   // cache-miss input is $0.55; cached ~$0.15
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2026-07-17",
    superseded_at:             "2026-10-01",
    notes:                     "Vendor-listed EOL 2026-05-25, now confirmed deprecated. Migrated to kimi-k2.7-code.",
  },
  {
    // Alias that auto-routes to Moonshot's current flagship — its concrete
    // target has always been ambiguous here, so it's superseded rather than
    // re-pointed at a new rate; falls through to FALLBACK_MODEL_PRICE if
    // an operator still has it set explicitly.
    model_id:                  "kimi-latest",
    vendor:                    "kimi",
    family:                    "kimi",
    label:                     "Kimi (latest alias)",
    input_cost_per_m_usd:       2.00,
    output_cost_per_m_usd:      5.00,
    cache_read_cost_per_m_usd:  0,
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2026-07-17",
    superseded_at:             "2026-10-01",
    notes:                     "Confirm the alias's current concrete target before re-pricing.",
  },
  {
    model_id:                  "kimi-k3",
    vendor:                    "kimi",
    family:                    "kimi",
    label:                     "Kimi K3",
    input_cost_per_m_usd:       3.00,
    output_cost_per_m_usd:      15.00,
    cache_read_cost_per_m_usd:  0.30,
    cache_write_cost_per_m_usd: 3.00,   // 5min-TTL tier; schema has no field for the 1h @ $6.00/M tier
    effective_at:              "2026-10-01",
    superseded_at:             null,
    notes:                     "The id the kimi 'frontier' class map resolves to (agent.py MODEL_CLASS_MAP). 1M-token context window.",
  },
  {
    model_id:                  "kimi-k2.7-code",
    vendor:                    "kimi",
    family:                    "kimi",
    label:                     "Kimi K2.7 Code",
    input_cost_per_m_usd:       0.95,
    output_cost_per_m_usd:      4.00,
    cache_read_cost_per_m_usd:  0.19,
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2026-10-01",
    superseded_at:             null,
    notes:                     "The id the kimi 'general' class map resolves to (agent.py MODEL_CLASS_MAP). 262K context window. A 2x-cost 'highspeed' variant exists — not registered unless an operator overrides to it.",
  },
  {
    model_id:                  "kimi-k2.6",
    vendor:                    "kimi",
    family:                    "kimi",
    label:                     "Kimi K2.6",
    input_cost_per_m_usd:       0.95,
    output_cost_per_m_usd:      4.00,
    cache_read_cost_per_m_usd:  0.16,
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2026-10-01",
    superseded_at:             null,
    notes:                     "The id the kimi 'cheap' class map resolves to (agent.py MODEL_CLASS_MAP). 262K context window.",
  },

  // ─── Meta / open-weight — billed only if hosted via vendor API ─────────
  {
    model_id:                  "llama-3.3-70b",
    vendor:                    "meta",
    family:                    "llama",
    label:                     "Llama 3.3 70B (hosted)",
    input_cost_per_m_usd:       0.59,
    output_cost_per_m_usd:      0.79,
    cache_read_cost_per_m_usd:  0,
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2024-12-01",
    superseded_at:             null,
    notes:                     "Hosted price (Together / Fireworks-class). Self-hosted Llama via Ollama uses self_hosted entry below.",
  },

  // ─── Self-hosted (no vendor cost — record tokens for capacity tracking) ─
  {
    model_id:                  "self-hosted",
    vendor:                    "self_hosted",
    family:                    "self_hosted",
    label:                     "Self-hosted (Ollama / vLLM / etc.)",
    input_cost_per_m_usd:       0,
    output_cost_per_m_usd:      0,
    cache_read_cost_per_m_usd:  0,
    cache_write_cost_per_m_usd: 0,
    effective_at:              "2025-01-01",
    superseded_at:             null,
    notes:                     "Tokens recorded for capacity tracking; vendor cost = 0.",
  },
];

/**
 * Look up the *currently-effective* price for a model. Returns the entry
 * whose `effective_at` is the most recent one ≤ `at` and whose
 * `superseded_at` is null or > `at`. Returns undefined if no match; the meter
 * then uses FALLBACK_MODEL_PRICE and says so in `price_source`.
 */
export function lookupModelPrice(
  model_id: string,
  at: Date = new Date(),
): ModelPrice | undefined {
  const atIso = at.toISOString();
  const candidates = activeCatalog.filter((p) =>
    p.model_id === model_id &&
    p.effective_at <= atIso &&
    (p.superseded_at === null || p.superseded_at > atIso)
  );
  if (candidates.length === 0) return undefined;
  // If multiple match (overlapping effective windows), pick the most
  // recently-effective one — that's the canonical current price.
  candidates.sort((a, b) => b.effective_at.localeCompare(a.effective_at));
  return candidates[0];
}

/** All currently-effective entries (where superseded_at is null). */
export function currentModelPrices(): ModelPrice[] {
  return activeCatalog.filter((p) => p.superseded_at === null);
}

/**
 * The catalog lookupModelPrice() and currentModelPrices() read. Starts as
 * the seed above; a server swaps in the one it loaded (current AND superseded
 * rows, so a lookup for a past date still finds the price of that day).
 *
 * Module state rather than a parameter so meterRun() keeps its signature —
 * every call site stays as it is. An empty list is refused: it would send
 * every run to the fallback price, and a read that came back empty is far
 * more likely a bug than a real catalog.
 */
let activeCatalog: readonly ModelPrice[] = MODEL_PRICES;

export function setModelPriceCatalog(rows: readonly ModelPrice[]): void {
  if (rows.length === 0) throw new Error("setModelPriceCatalog: refusing an empty catalog");
  activeCatalog = rows;
}

/** Back to the code seed. For tests. */
export function resetModelPriceCatalog(): void {
  activeCatalog = MODEL_PRICES;
}

/** The whole active catalog, superseded rows included. */
export function modelPriceCatalog(): readonly ModelPrice[] {
  return activeCatalog;
}

/**
 * Used when a model is not in the price book. Picked
 * to be expensive enough that we don't bleed money silently — the operator
 * is supposed to see `price_source: "fallback"` in the usage report and add the
 * row to the registry.
 */
export const FALLBACK_MODEL_PRICE: ModelPrice = {
  model_id:                  "__fallback__",
  vendor:                    "anthropic",
  family:                    "fallback",
  label:                     "Unknown model (fallback price)",
  // Match Sonnet rates as a safe default — overestimates for cheap models,
  // underestimates for opus, but never close to free.
  input_cost_per_m_usd:       3.00,
  output_cost_per_m_usd:     15.00,
  cache_read_cost_per_m_usd:  0.30,
  cache_write_cost_per_m_usd: 3.75,
  effective_at:              "2025-01-01",
  superseded_at:             null,
};

const ISO_DAY = /^\d{4}-\d{2}-\d{2}(T[0-9:.]+Z)?$/;

/**
 * Checks a price book read from outside the code (a file, a request) and returns it typed. Only the model, its input and
 * output price and the day it took effect are required. Throws one Error listing every problem.
 */
export function parseModelPrices(input: unknown): ModelPrice[] {
  if (!Array.isArray(input) || input.length === 0) throw new Error("invalid price book: expected a non-empty array of prices");
  const problems: string[] = [];
  const rows: ModelPrice[] = [];
  const price = (v: unknown) => typeof v === "number" && Number.isFinite(v) && v >= 0;
  input.forEach((raw: unknown, i) => {
    const at = `prices[${i}]`;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      problems.push(`${at}: expected an object`);
      return;
    }
    const p = raw as Record<string, unknown>;
    const before = problems.length;
    if (typeof p.model_id !== "string" || p.model_id.trim() === "") problems.push(`${at}.model_id: required`);
    for (const field of ["input_cost_per_m_usd", "output_cost_per_m_usd"] as const) {
      if (!price(p[field])) problems.push(`${at}.${field}: a number of USD per million tokens, 0 or more`);
    }
    for (const field of ["cache_read_cost_per_m_usd", "cache_write_cost_per_m_usd"] as const) {
      if (p[field] !== undefined && !price(p[field])) problems.push(`${at}.${field}: a number of USD per million tokens, 0 or more`);
    }
    if (typeof p.effective_at !== "string" || !ISO_DAY.test(p.effective_at)) problems.push(`${at}.effective_at: a date such as 2026-05-03`);
    if (p.superseded_at !== undefined && p.superseded_at !== null && (typeof p.superseded_at !== "string" || !ISO_DAY.test(p.superseded_at))) {
      problems.push(`${at}.superseded_at: a date such as 2026-05-03, or null`);
    } else if (typeof p.superseded_at === "string" && typeof p.effective_at === "string" && p.superseded_at <= p.effective_at) {
      problems.push(`${at}.superseded_at: must be after effective_at`);
    }
    for (const field of ["vendor", "family", "label", "notes"] as const) {
      if (p[field] !== undefined && typeof p[field] !== "string") problems.push(`${at}.${field}: text`);
    }
    if (problems.length > before) return;
    const vendor = (p.vendor as string | undefined) ?? "custom";
    rows.push({
      model_id: p.model_id as string,
      vendor,
      family: (p.family as string | undefined) ?? vendor,
      label: (p.label as string | undefined) ?? (p.model_id as string),
      input_cost_per_m_usd: p.input_cost_per_m_usd as number,
      output_cost_per_m_usd: p.output_cost_per_m_usd as number,
      cache_read_cost_per_m_usd: (p.cache_read_cost_per_m_usd as number | undefined) ?? 0,
      cache_write_cost_per_m_usd: (p.cache_write_cost_per_m_usd as number | undefined) ?? 0,
      effective_at: p.effective_at as string,
      superseded_at: (p.superseded_at as string | null | undefined) ?? null,
      ...(p.notes !== undefined ? { notes: p.notes as string } : {}),
    });
  });
  if (problems.length > 0) throw new Error(`invalid price book:\n - ${problems.join("\n - ")}`);
  return rows;
}
