/**
 * What a plan's numbers say about something the caller measured, and the words a refusal uses. Pure: whoever implements
 * the port finds the account's plan and sends the event.
 */
import { isUnlimited, type PlanCatalog, type PricingTier } from "./plans.js";
import type { BillingEvent } from "./events.js";
import type { QuotaInput, QuotaResult } from "./port.js";

/** What each of the default catalog's caps counts, singular and plural. Another name reads as itself, without its `max_`. */
const NOUNS: Record<string, [one: string, many: string]> = {
  max_apps: ["app", "apps"],
  max_agents: ["agent", "agents"],
  max_flows: ["flow", "flows"],
  max_workspaces: ["workspace", "workspaces"],
  max_runs_per_month: ["run a month", "runs a month"],
};

function noun(name: string, count: number): string {
  const plain = name.replace(/^max_/, "").replace(/_/g, " ");
  const [one, many] = NOUNS[name] ?? [plain, plain];
  return count === 1 ? one : many;
}

/** The plan's number for `name`: a cap on what the account has, or a limit on calls. Null when the plan does not list it. */
export function planLimit(tier: PricingTier, name: string): { limit: number; kind: "cap" | "rate" } | null {
  const cap = Object.entries(tier.hard_caps).find(([key]) => key === name);
  if (cap) return { limit: cap[1], kind: "cap" };
  const rate = Object.entries(tier.rate_limits).find(([key]) => key === name);
  return rate ? { limit: rate[1], kind: "rate" } : null;
}

/** The sentence that ends a refused cap: the next plan up the ladder that allows `needed`, when one does. */
function upgradeHint(plans: PlanCatalog, tier: PricingTier, name: string, needed: number): string {
  const at = plans.plans.findIndex((p) => p.slug === tier.slug);
  for (const next of at < 0 ? [] : plans.plans.slice(at + 1)) {
    const found = planLimit(next, name);
    if (found && (isUnlimited(found.limit) || found.limit >= needed)) {
      return ` Upgrade to ${next.label} for ${isUnlimited(found.limit) ? "unlimited" : found.limit.toLocaleString()}.`;
    }
  }
  return "";
}

/** The verdict, and the event to send when it is a refusal. Over means `used + adding` is past the number, so a number the account has reached refuses one more. */
export function judgeQuota(
  plans: PlanCatalog,
  tier: PricingTier,
  account_id: string,
  input: Pick<QuotaInput, "name" | "used" | "adding">,
): { result: QuotaResult; event: BillingEvent | null } {
  const { name, used } = input;
  const adding = Math.max(0, input.adding ?? 1);
  const found = planLimit(tier, name);
  if (!found || isUnlimited(found.limit) || !(used + adding > found.limit)) return { result: { allowed: true }, event: null };

  const { limit } = found;
  if (found.kind === "rate") {
    return {
      result: {
        allowed: false,
        reason: "rate_limited",
        limit,
        message: `Rate limit hit on ${name} (${tier.label} plan: ${limit.toLocaleString()}/min). Wait a moment or upgrade your plan.`,
      },
      event: { type: "rate.limited", account_id, dimension: name, plan_label: tier.label, limit, load: used, weight: adding },
    };
  }
  const hint = upgradeHint(plans, tier, name, used + adding);
  const extra = adding > 1 ? `, and this adds ${adding.toLocaleString()}` : "";
  return {
    result: {
      allowed: false,
      reason: "quota_reached",
      limit,
      message: `Your ${tier.label} plan allows ${limit.toLocaleString()} ${noun(name, limit)}. You're at ${used.toLocaleString()}${extra}.${hint}`,
    },
    event: { type: "quota.reached", account_id, resource: noun(name, 2), plan_label: tier.label, count: used, cap: limit, upgrade_hint: hint },
  };
}
