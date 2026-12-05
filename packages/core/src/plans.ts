/**
 * Plans: what an account is granted each cycle, what it may do per minute, and what the host may let it create.
 *
 * A catalog is a list of plans in ladder order, cheapest first. The order matters in one place: a refusal names the
 * next plan up, which is the one after the account's own when that one grants more credits.
 */

/** No limit. Every limit below uses it. */
export const UNLIMITED = -1;

/** Is `n` the "no limit" value? */
export function isUnlimited(n: number): boolean {
  return n < 0;
}

/** Resource name to the most of it a plan allows. Billing carries these for the host to enforce: it cannot count the host's own resources. */
export type TierHardCaps = Record<string, number>;

/** Dimension name to how many calls a plan allows. `concurrent_*` dimensions count calls in flight; the others, calls in a rolling minute. */
export type TierRateLimits = Record<string, number>;

export type TierSlug = string;

export interface PricingTier {
  slug: TierSlug;
  label: string;
  /** Monthly price in USD, for display. -1 means "contact sales". */
  monthly_price_usd: number;
  /** Credits granted each 30-day cycle. -1 means the plan has no credit limit, and an account on it is never refused. */
  monthly_grant_credits: number;
  hard_caps: TierHardCaps;
  rate_limits: TierRateLimits;
  /** Whether the plan can be taken without talking to anyone. */
  self_serve: boolean;
  /** Display copy, passed through untouched. */
  tagline?: string;
  features?: string[];
}

/** The limits the default catalog sets on every one of its plans. */
export interface DefaultTier extends PricingTier {
  hard_caps: TierHardCaps & { max_apps: number; max_agents: number; max_flows: number; max_workspaces: number; max_runs_per_month: number };
  rate_limits: TierRateLimits & { runs_per_minute: number; concurrent_runs: number; tokens_per_minute: number; vendor_usd_per_minute: number; webhook_per_minute: number };
}

export interface PlanCatalog {
  readonly plans: readonly PricingTier[];
  /** What an account on a plan the catalog does not know is treated as. */
  readonly fallback: PricingTier;
  get(slug: string | null | undefined): PricingTier | undefined;
  /** The plan after this one in the ladder, when it grants more credits than this one. */
  nextUp(tier: PricingTier): PricingTier | undefined;
}

/** Everything wrong with a catalog, in one error, so a file with five mistakes is fixed in one go. */
export class CatalogError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid plan catalog:\n - ${problems.join("\n - ")}`);
    this.name = "CatalogError";
  }
}

const SLUG = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const isLimit = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && (v >= 0 || v === UNLIMITED);

/** Checks plans read from outside the code (a file, a request) and returns them typed. Throws one CatalogError listing every problem. */
export function parsePlans(input: unknown): PricingTier[] {
  if (!Array.isArray(input) || input.length === 0) throw new CatalogError(["expected a non-empty array of plans"]);
  const problems: string[] = [];
  const seen = new Set<string>();
  const plans: PricingTier[] = [];
  input.forEach((raw: unknown, i) => {
    const at = `plans[${i}]`;
    if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
      problems.push(`${at}: expected an object`);
      return;
    }
    const p = raw as Record<string, unknown>;
    const before = problems.length;
    if (typeof p.slug !== "string" || !SLUG.test(p.slug)) problems.push(`${at}.slug: lowercase letters, digits, "_" or "-", up to 64 characters`);
    else if (seen.has(p.slug)) problems.push(`${at}.slug: "${p.slug}" is listed twice`);
    else seen.add(p.slug);
    if (typeof p.label !== "string" || p.label.trim() === "") problems.push(`${at}.label: required`);
    const grant = p.monthly_grant_credits;
    if (typeof grant !== "number" || !Number.isInteger(grant) || (grant < 0 && grant !== UNLIMITED)) {
      problems.push(`${at}.monthly_grant_credits: a whole number of credits, or -1 for no limit`);
    }
    const price = p.monthly_price_usd ?? 0;
    if (typeof price !== "number" || !Number.isFinite(price)) problems.push(`${at}.monthly_price_usd: a number`);
    const limits: Record<"hard_caps" | "rate_limits", Record<string, number>> = { hard_caps: {}, rate_limits: {} };
    for (const field of ["hard_caps", "rate_limits"] as const) {
      const v = p[field] ?? {};
      if (typeof v !== "object" || v === null || Array.isArray(v)) {
        problems.push(`${at}.${field}: an object of name to limit`);
        continue;
      }
      for (const [k, n] of Object.entries(v)) {
        if (isLimit(n)) limits[field][k] = n;
        else problems.push(`${at}.${field}.${k}: a number from 0 up, or -1 for no limit`);
      }
    }
    if (p.self_serve !== undefined && typeof p.self_serve !== "boolean") problems.push(`${at}.self_serve: true or false`);
    if (p.tagline !== undefined && typeof p.tagline !== "string") problems.push(`${at}.tagline: text`);
    if (p.features !== undefined && (!Array.isArray(p.features) || p.features.some((f) => typeof f !== "string"))) problems.push(`${at}.features: a list of text`);
    if (problems.length > before) return;
    plans.push({
      slug: p.slug as string,
      label: p.label as string,
      monthly_price_usd: price as number,
      monthly_grant_credits: grant as number,
      hard_caps: limits.hard_caps,
      rate_limits: limits.rate_limits,
      self_serve: (p.self_serve as boolean | undefined) ?? true,
      ...(p.tagline !== undefined ? { tagline: p.tagline as string } : {}),
      ...(p.features !== undefined ? { features: p.features as string[] } : {}),
    });
  });
  if (problems.length > 0) throw new CatalogError(problems);
  return plans;
}

/**
 * A lookup over plans. `fallback` names the plan an account on an unknown plan is treated as (the first plan that costs
 * nothing, else the first plan, when not given).
 */
export function createPlanCatalog(plans: readonly PricingTier[], opts: { fallback?: string } = {}): PlanCatalog {
  const first = plans[0];
  if (!first) throw new CatalogError(["a catalog needs at least one plan"]);
  const bySlug = new Map(plans.map((p) => [p.slug, p] as const));
  if (bySlug.size !== plans.length) throw new CatalogError(["two plans share a slug"]);
  const fallback = opts.fallback === undefined ? (plans.find((p) => p.monthly_price_usd === 0) ?? first) : bySlug.get(opts.fallback);
  if (!fallback) throw new CatalogError([`the fallback plan "${opts.fallback}" is not in the catalog`]);
  return {
    plans,
    fallback,
    get: (slug) => (slug ? bySlug.get(slug) : undefined),
    nextUp(tier) {
      const i = plans.findIndex((p) => p.slug === tier.slug);
      const next = i < 0 ? undefined : plans[i + 1];
      return next && next.monthly_grant_credits > tier.monthly_grant_credits ? next : undefined;
    },
  };
}

/**
 * The catalog this module was extracted with. It is what the tests are written for and what a server uses until it is given
 * its own (see docs/configuration.md); examples/plans.json has a plainer one to start from.
 */
export const DEFAULT_PLANS: DefaultTier[] = [
  {
    slug: "personal",
    label: "Free trial",
    monthly_price_usd: 0,
    monthly_grant_credits: 100,
    self_serve: true,
    hard_caps: { max_apps: 3, max_agents: 5, max_flows: 3, max_workspaces: 1, max_runs_per_month: 500 },
    rate_limits: { runs_per_minute: 10, concurrent_runs: 3, tokens_per_minute: 100_000, vendor_usd_per_minute: 0.5, webhook_per_minute: 30 },
  },
  {
    slug: "studio",
    label: "Studio",
    monthly_price_usd: 20,
    monthly_grant_credits: 1000,
    self_serve: true,
    hard_caps: { max_apps: 10, max_agents: 25, max_flows: 15, max_workspaces: 2, max_runs_per_month: 10_000 },
    rate_limits: { runs_per_minute: 60, concurrent_runs: 10, tokens_per_minute: 1_000_000, vendor_usd_per_minute: 5, webhook_per_minute: 200 },
  },
  {
    slug: "standard",
    label: "Standard",
    monthly_price_usd: 45,
    monthly_grant_credits: 450_000,
    self_serve: true,
    hard_caps: { max_apps: 15, max_agents: 40, max_flows: 25, max_workspaces: 3, max_runs_per_month: 25_000 },
    rate_limits: { runs_per_minute: 100, concurrent_runs: 15, tokens_per_minute: 2_000_000, vendor_usd_per_minute: 8, webhook_per_minute: 300 },
  },
  {
    slug: "growth",
    label: "Growth",
    monthly_price_usd: 89,
    monthly_grant_credits: 890_000,
    self_serve: true,
    hard_caps: { max_apps: 30, max_agents: 100, max_flows: 50, max_workspaces: 5, max_runs_per_month: 50_000 },
    rate_limits: { runs_per_minute: 200, concurrent_runs: 30, tokens_per_minute: 5_000_000, vendor_usd_per_minute: 15, webhook_per_minute: 600 },
  },
  {
    slug: "advance",
    label: "Advance",
    monthly_price_usd: 199,
    monthly_grant_credits: 1_990_000,
    self_serve: true,
    hard_caps: { max_apps: 60, max_agents: 250, max_flows: 120, max_workspaces: 15, max_runs_per_month: 150_000 },
    rate_limits: { runs_per_minute: 400, concurrent_runs: 60, tokens_per_minute: 15_000_000, vendor_usd_per_minute: 30, webhook_per_minute: 1200 },
  },
  {
    slug: "team",
    label: "Team",
    monthly_price_usd: 200,
    monthly_grant_credits: 10_000,
    self_serve: true,
    hard_caps: { max_apps: 50, max_agents: 200, max_flows: 100, max_workspaces: 10, max_runs_per_month: 100_000 },
    rate_limits: { runs_per_minute: 300, concurrent_runs: 50, tokens_per_minute: 10_000_000, vendor_usd_per_minute: 25, webhook_per_minute: 1000 },
  },
  {
    slug: "business",
    label: "Business",
    monthly_price_usd: 2000,
    monthly_grant_credits: 100_000,
    self_serve: true,
    hard_caps: { max_apps: UNLIMITED, max_agents: UNLIMITED, max_flows: UNLIMITED, max_workspaces: 50, max_runs_per_month: UNLIMITED },
    rate_limits: { runs_per_minute: 1500, concurrent_runs: 250, tokens_per_minute: 50_000_000, vendor_usd_per_minute: 100, webhook_per_minute: 5000 },
  },
  {
    slug: "enterprise",
    label: "Enterprise",
    monthly_price_usd: -1,
    monthly_grant_credits: 1_000_000,
    self_serve: false,
    hard_caps: { max_apps: UNLIMITED, max_agents: UNLIMITED, max_flows: UNLIMITED, max_workspaces: UNLIMITED, max_runs_per_month: UNLIMITED },
    rate_limits: { runs_per_minute: UNLIMITED, concurrent_runs: UNLIMITED, tokens_per_minute: UNLIMITED, vendor_usd_per_minute: UNLIMITED, webhook_per_minute: UNLIMITED },
  },
];

/** The plan an account starts on when nothing else says. */
export const DEFAULT_PERSONAL_TIER: TierSlug = "personal";

export const PRICING_TIERS: DefaultTier[] = DEFAULT_PLANS;

export const defaultPlanCatalog: PlanCatalog = createPlanCatalog(DEFAULT_PLANS, { fallback: DEFAULT_PERSONAL_TIER });

/** A plan of the default catalog, or undefined for a slug it does not have. */
export function tierBySlug(slug: string): DefaultTier | undefined {
  return DEFAULT_PLANS.find((t) => t.slug === slug);
}
