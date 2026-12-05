/**
 * The meter: turns a usage report (a model and its token counts) into credits.
 *
 * It is the one place where:
 *   1. the vendor's price for the model applies (prices.ts),
 *   2. the margin is layered on top,
 *   3. dollars become credits at a fixed ratio,
 *   4. an account's own price, when it has one, takes the place of the book's.
 *
 * Money discipline:
 *   - 1 credit = $0.0001 of customer-facing price (10,000 credits per $1), unless BILLING_USD_PER_CREDIT says otherwise.
 *   - BILLING_MARGIN_MULTIPLIER (default 1.15) marks the vendor's price up before it is converted, so $1 of vendor cost
 *     bills as $1.15, which is 11,500 credits.
 *   - A charge rounds *up* to a whole credit, so the fractions that add up across millions of calls are never lost.
 *   - Both numbers are read once, when this module loads, so every process of a deployment prices the same way.
 */

import {
  lookupModelPrice,
  FALLBACK_MODEL_PRICE,
  type ModelPrice,
  type ModelVendor,
} from "./prices.js";

function positiveNumber(name: string, fallback: number): number {
  const raw = typeof process === "undefined" ? undefined : process.env[name];
  if (raw === undefined || raw === "") return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n <= 0) throw new Error(`${name} must be a number above 0, got "${raw}"`);
  return n;
}

/** USD per credit. 1 cr = $0.0001, so $1 of customer billing is 10,000 credits. */
const USD_PER_CREDIT = positiveNumber("BILLING_USD_PER_CREDIT", 0.0001);

/**
 * Margin multiplier applied to the vendor's price before converting to credits. 1.15 is a 15% margin; 1.0 bills at cost.
 */
const MARGIN_MULTIPLIER = positiveNumber("BILLING_MARGIN_MULTIPLIER", 1.15);

/** Where the price the meter used came from. Recorded on each charge so it can be audited. */
export type PriceSource =
  | "canonical" // a row of the price book
  | "account_override" // a price the host's lookup gave for this account
  | "fallback"; // the model is not in the book, so FALLBACK_MODEL_PRICE was used

/**
 * A price an account pays instead of the book's, for a negotiated contract. Return null to leave the book's price in
 * force; return a ModelPrice to lock the meter to it for this account and model.
 */
export type PriceOverrideLookup = (args: {
  account_id: string;
  model_id: string;
  at?: Date;
}) => ModelPrice | null;

const NO_OVERRIDES: PriceOverrideLookup = () => null;

/** The two numbers that turn a vendor's price into credits. A server publishes its own, so a client prices the way the server does. */
export interface MeterConfig {
  USD_PER_CREDIT: number;
  MARGIN_MULTIPLIER: number;
}

/**
 * What the meter is told. Token counts are integers and the cache counts default to 0. `at` is when the call happened:
 * the price in force on that day is used, so a charge recorded late costs what it would have then.
 */
export interface MeterInput {
  account_id: string;
  model_id: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  at?: Date;
}

/**
 * What the meter works out. cost_usd is the vendor's price plus the margin and cost_credits is the same in credits.
 * Both belong on the record of the call, so the trail is complete.
 */
export interface MeterResult {
  cost_usd: number;
  cost_credits: number;
  /** Before the margin, for margin reporting. */
  vendor_usd: number;
  /** cost_usd less vendor_usd. */
  margin_usd: number;
  /** margin_usd as a percentage of vendor_usd. */
  margin_pct: number;
  price_source: PriceSource;
  /** The ModelPrice.model_id that priced it, or "__fallback__". */
  matched_model: string;
  /** The price-book row that priced it, as `<model>@<effective_at>`: which version of the rates was charged. */
  rate_card: string;
  vendor: ModelVendor;
  breakdown: {
    input_usd: number;
    output_usd: number;
    cache_read_usd: number;
    cache_write_usd: number;
  };
}

/**
 * The cost of one call. A pure function: no IO, nothing written. The caller records what it returns.
 *
 * At least 1 credit even for a trivial call (zero tokens, say), so nothing is free by accident.
 *
 * A model that is not in the price book is priced at FALLBACK_MODEL_PRICE (a Sonnet-class rate, which overestimates for
 * cheap models) and `price_source` says "fallback", so the caller can raise it with whoever keeps the book.
 */
export function meterRun(input: MeterInput, overrides: PriceOverrideLookup = NO_OVERRIDES, config: MeterConfig = METER_CONSTANTS): MeterResult {
  const at = input.at ?? new Date();

  // 1) Resolve the price: the account's own, then the book's, then the fallback.
  const overridePrice = overrides({ account_id: input.account_id, model_id: input.model_id, at });
  let price: ModelPrice;
  let source: PriceSource;
  if (overridePrice) {
    price = overridePrice;
    source = "account_override";
  } else {
    const canonical = lookupModelPrice(input.model_id, at);
    if (canonical) {
      price = canonical;
      source = "canonical";
    } else {
      price = FALLBACK_MODEL_PRICE;
      source = "fallback";
    }
  }

  // 2) The vendor's price for each kind of token.
  const inTok = Math.max(0, input.input_tokens);
  const outTok = Math.max(0, input.output_tokens);
  const cacheRTok = Math.max(0, input.cache_read_tokens ?? 0);
  const cacheWTok = Math.max(0, input.cache_write_tokens ?? 0);

  const input_usd = (inTok / 1_000_000) * price.input_cost_per_m_usd;
  const output_usd = (outTok / 1_000_000) * price.output_cost_per_m_usd;
  const cache_read_usd = (cacheRTok / 1_000_000) * price.cache_read_cost_per_m_usd;
  const cache_write_usd = (cacheWTok / 1_000_000) * price.cache_write_cost_per_m_usd;

  const vendor_usd = input_usd + output_usd + cache_read_usd + cache_write_usd;

  // 3) The margin makes it the customer-facing price.
  const cost_usd = vendor_usd * config.MARGIN_MULTIPLIER;

  // 4) Credits, rounded up and never below 1.
  const cost_credits = Math.max(1, Math.ceil(cost_usd / config.USD_PER_CREDIT));

  return {
    cost_usd,
    cost_credits,
    vendor_usd,
    margin_usd: cost_usd - vendor_usd,
    margin_pct: vendor_usd > 0 ? ((cost_usd - vendor_usd) / vendor_usd) * 100 : 0,
    price_source: source,
    matched_model: price.model_id,
    rate_card: `${price.model_id}@${price.effective_at}`,
    vendor: price.vendor,
    breakdown: {
      input_usd,
      output_usd,
      cache_read_usd,
      cache_write_usd,
    },
  };
}

/** Any USD figure as credits, rounded up. For budgets and cost ceilings written in dollars but kept as credits. */
export function usdToCredits(usd: number, config: MeterConfig = METER_CONSTANTS): number {
  return Math.max(0, Math.ceil(usd / config.USD_PER_CREDIT));
}

/** The inverse of usdToCredits, for showing what a balance is worth. */
export function creditsToUsd(credits: number, config: MeterConfig = METER_CONSTANTS): number {
  return Math.max(0, credits * config.USD_PER_CREDIT);
}

/** The two numbers, for display. Read these, not process.env, so what is shown is what is charged. */
export const METER_CONSTANTS = {
  USD_PER_CREDIT,
  MARGIN_MULTIPLIER,
  /** Credits per dollar of customer billing, for lines like "10,000 credits = $1". */
  CREDITS_PER_DOLLAR: Math.round(1 / USD_PER_CREDIT),
};
