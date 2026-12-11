/**
 * What product code may ask of billing. Every call names its account explicitly, never from
 * request scope, so an implementation can live in another process.
 */
import type { MeterInput, MeterResult } from "./meter.js";
import type { TierSlug } from "./plans.js";

/**
 * A limit a plan sets. These five ship with the default catalog; a catalog may name others, and a dimension it does not
 * mention is not limited. A name starting `concurrent_` counts calls in flight, every other one counts calls in a rolling minute.
 */
export type RateDimension =
  | "runs_per_minute"
  | "concurrent_runs"
  | "tokens_per_minute"
  | "vendor_usd_per_minute"
  | "webhook_per_minute"
  | (string & {});

/** Does the dimension count calls in flight (true) or calls in a rolling minute (false)? */
export const isConcurrentDimension = (dimension: string): boolean => dimension.startsWith("concurrent_");

export interface AuthorizeInput {
  account_id: string;
  estimate_credits: number;
}

export type AuthorizeResult =
  | { allowed: true }
  | { allowed: false; reason: "insufficient_credits"; message: string };

export interface RateInput {
  account_id: string;
  dimension: RateDimension;
  weight?: number;
  /** Counted apart from the uses that refuse, with no event: for reporting what a limit would do before it is applied. */
  report_only?: boolean;
}

/** `release` frees a `concurrent_*` slot, once however often it is called; it does nothing for the rolling-window dimensions. */
export type RateResult =
  | { allowed: true; release: () => void }
  | { allowed: false; reason: "rate_limited"; message: string };

/**
 * One of the plan's numbers, asked about something the caller measured. `name` is the catalog's own: a cap on what the
 * account has (max_agents) or a ceiling per minute (tokens_per_minute). A name the plan does not list, or lists as -1,
 * is not limited.
 */
export interface QuotaInput {
  account_id: string;
  name: string;
  /** What the caller measured: how many the account has now, or how much it used in the last minute. */
  used: number;
  /** What the caller is about to add. 0 asks only whether the account is already over. Defaults to 1. */
  adding?: number;
}

/** A cap that is reached is `quota_reached`; a ceiling per minute that is passed is `rate_limited`. `limit` is the plan's number. */
export type QuotaResult =
  | { allowed: true }
  | { allowed: false; reason: "quota_reached" | "rate_limited"; message: string; limit: number };

/**
 * What the meter worked out for a charge, so billing that keeps usage events can record what it cost the vendor, what it
 * was priced at and which version of the rates did it. Today's wallet ignores it. Without it a charge is still made.
 */
export interface UsageDetail {
  /** The model asked for. It may not be in the price book, which `meter.price_source` then says. */
  model?: string;
  /** What was counted, by name: input_tokens, output_tokens, cache_read_tokens, cache_write_tokens. */
  quantities?: Record<string, number>;
  /** What `price()` returned for them. */
  meter: Pick<MeterResult, "vendor_usd" | "cost_usd" | "price_source" | "rate_card">;
  /** Who and what it was for, to group by: workspace_id, agent_id. A missing one is left out. */
  dimensions?: Record<string, string | null | undefined>;
}

/** `idempotency_key` names the thing billed (a run id); the local adapter ignores it, a remote one dedupes on it. */
export type UsageRecord =
  | { kind: "run"; account_id: string; idempotency_key: string; credits: number; detail?: UsageDetail }
  | {
      kind: "usage";
      account_id: string;
      idempotency_key: string;
      credits: number;
      cost_usd?: number;
      meter_sku: string;
      ref?: Record<string, unknown>;
      detail?: UsageDetail;
    };

export interface WalletState {
  tier_slug: TierSlug;
  monthly_grant_credits: number;
  adjustments_credits: number;
  effective_grant_credits: number;
  used_credits: number;
  pct_used: number;
  state: "ok" | "warn" | "blocked";
  source: "column" | "sum";
  /**
   * What the account can still spend, as one figure for everything that asks: the balance `authorize` decides on, so
   * credits carried in from earlier cycles are in it, though neither the cycle's grant nor the credits used show them.
   * Never below 0; -1 on a plan with no limit.
   */
  available_credits: number;
}

/** Credits added to an account outside usage (a top-up, refund or promo); negative takes credits back. */
export interface GrantInput {
  account_id: string;
  credits: number;
  reason: "topup" | "refund" | "promo";
  /** Names the payment or admin action; the local adapter ignores it, a remote one dedupes on it. */
  idempotency_key: string;
  ref?: Record<string, unknown>;
}

export interface PlanInput {
  account_id: string;
  plan: string;
  /** Also start a fresh grant cycle today, as a purchase does: the unused old grant expires, bought credits carry. */
  new_cycle?: boolean;
  /** Names the purchase or admin action; the local adapter ignores it, a remote one dedupes on it. Without one, every call is its own request. */
  idempotency_key?: string;
}

/** The balance column against the balance derived from grants, usage and top-ups. */
export interface ParityResult {
  column_balance: number | null;
  derived_balance: number;
  delta: number;
  drift: boolean;
  credits_per_month: number;
  used_this_period: number;
  adj_this_period: number;
}

export interface RenewalSummary {
  examined: number;
  reset: number;
  skipped: number;
  errored: number;
}

export interface ReconcileSummary {
  examined: number;
  drifted: number;
  errored: number;
  drifts: Array<{ account_id: string; column: number | null; derived: number; delta: number }>;
}

export interface BillingPort {
  /** Pre-flight: may this account spend about `estimate_credits` now? */
  authorize(input: AuthorizeInput): Promise<AuthorizeResult>;
  acquireRate(input: RateInput): Promise<RateResult>;
  /** The plan's cap or ceiling for `name`, judged against what the caller measured. The caller counts; billing knows the plan. */
  quota(input: QuotaInput): Promise<QuotaResult>;
  /** Local pricing with no round trip, so estimates stay cheap. */
  price(input: MeterInput): MeterResult;
  /** Never rejects: a billing failure must not fail work that already happened. */
  recordUsage(usage: UsageRecord): Promise<void>;
  state(input: { account_id: string }): Promise<WalletState>;
  /** Rejects if the credit can't be recorded, so a payment can be retried instead of lost. */
  grant(input: GrantInput): Promise<void>;
  /** False for a plan the catalog doesn't know, in which case nothing changes. */
  applyPlan(input: PlanInput): Promise<boolean>;
  parity(input: { account_id: string }): Promise<ParityResult>;
  /** Start of the account's current grant period. */
  periodStart(input: { account_id: string }): Promise<Date>;
  /** Called when an account is seen, so one that predates a materialized balance gets it. Idempotent. */
  ensureAccount(input: { account_id: string; plan: string }): Promise<void>;
}

/** Scheduled work. The local implementation runs it in this process; a remote service runs its own. */
export interface BillingJobs {
  renewGrants(now?: Date): Promise<RenewalSummary>;
  reconcile(): Promise<ReconcileSummary>;
}
