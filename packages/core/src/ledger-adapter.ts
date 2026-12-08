/**
 * The billing port on the credit ledger. Host-side glue: it knows the plan catalog, the refusal wording
 * and the events, and ./ledger/ knows none of that. The books live in the ledger's own database, which the
 * caller opens and passes in. The server hands it the plan catalog and a database, and so does anyone using it as a library.
 */
import { randomUUID } from "node:crypto";
import { meterRun } from "./meter.js";
import { defaultPlanCatalog, isUnlimited, type PlanCatalog, type PricingTier } from "./plans.js";
import { emitBillingEvent, type BillingEvent } from "./events.js";
import {
  AccountNotFound, authorize as authorizeCredits, draw, findAccount, getAccount, grant as grantCredits, listAccounts, openAccount,
  type LedgerDb,
} from "./ledger/ledger.js";
import { parity as parityOf, periodStart as periodStartOf, renew, setPlan, walletView } from "./ledger/plans.js";
import { InvalidUsageEvent } from "./ledger/usage-event.js";
import { isConcurrentDimension, type BillingJobs, type BillingPort, type ParityResult, type RateDimension, type RateResult, type WalletState } from "./port.js";
import { usageEventOf } from "./usage-event-of.js";

export interface LedgerBillingOptions {
  db: LedgerDb;
  /** The namespace this product's accounts live in. */
  product?: string;
  /** The plans an account can be on. Defaults to the catalog this module was extracted with. */
  plans?: PlanCatalog;
  /** Let a request through that would be refused, and warn instead. Defaults to BILLING_SOFT_LIMITS=1. */
  soft?: boolean;
  /** The clock every call reads. Tests move it; production leaves it alone. */
  now?: () => Date;
  /** How many accounts the reconcile job reads at a time. */
  pageSize?: number;
  /** Where events go. The default is the product's own bus; a shadow copy keeps them to itself so the product hears each only once. */
  emit?: (event: BillingEvent) => void | Promise<void>;
  /** A charge the ledger could not take is thrown, not logged and dropped, for a caller that has to know it failed: the shadow. */
  reportFailures?: boolean;
}

const WINDOW_MS = 60_000;

const unlimited = (tier: PricingTier) => isUnlimited(tier.monthly_grant_credits);
/** The ledger holds credits a cycle; a plan with no credit limit grants none and is never refused. */
const cycleCredits = (tier: PricingTier) => (unlimited(tier) ? 0 : tier.monthly_grant_credits);

/** What a refusal ends with: the next plan up, when it grants more. */
function upgradeHint(plans: PlanCatalog, tier: PricingTier): string {
  const next = plans.nextUp(tier);
  return next ? ` Upgrade to ${next.label} for ${next.monthly_grant_credits.toLocaleString()} credits/month.` : "";
}

/** Ids never change once made, so lookups are kept. The map is emptied when it grows past `max`. */
class Remembered<V> {
  private readonly map = new Map<string, V>();
  constructor(private readonly max = 10_000) {}
  get(key: string): V | undefined {
    return this.map.get(key);
  }
  set(key: string, value: V): void {
    if (this.map.size >= this.max) this.map.clear();
    this.map.set(key, value);
  }
  delete(key: string): void {
    this.map.delete(key);
  }
}

interface Slot {
  at: number;
  weight: number;
}

/** Per-process buckets, as today's limiter keeps them: a rolling minute, or a count of runs in flight. */
class RateBuckets {
  private readonly held = new Map<string, Slot[]>();

  constructor(private readonly emit: (event: BillingEvent) => void | Promise<void>) {}

  acquire(account_id: string, dimension: RateDimension, weight: number, tier: PricingTier): RateResult {
    const limit = tier.rate_limits[dimension] ?? -1;
    if (isUnlimited(limit)) return { allowed: true, release: () => {} };
    const key = `${account_id}|${dimension}`;
    const now = Date.now();
    const live = (this.held.get(key) ?? []).filter((s) => isConcurrentDimension(dimension) || s.at > now - WINDOW_MS);
    const load = live.reduce((total, s) => total + s.weight, 0);
    if (load + weight > limit) {
      this.held.set(key, live);
      void this.emit({ type: "rate.limited", account_id, dimension, plan_label: tier.label, limit, load, weight });
      return {
        allowed: false,
        reason: "rate_limited",
        message: `Rate limit hit on ${dimension} (${tier.label} plan: ${limit.toLocaleString()}/min). Wait a moment or upgrade your plan.`,
      };
    }
    const slot = { at: now, weight };
    live.push(slot);
    this.held.set(key, live);
    return {
      allowed: true,
      // A slot is removed by identity, so releasing it twice frees it once.
      release: () => {
        if (isConcurrentDimension(dimension)) this.held.set(key, (this.held.get(key) ?? []).filter((s) => s !== slot));
      },
    };
  }
}

function toParity(p: Awaited<ReturnType<typeof parityOf>>): ParityResult {
  return {
    column_balance: p.stored,
    derived_balance: p.replayed,
    delta: p.stored - p.replayed,
    drift: p.violations.length > 0 || p.stored !== p.replayed,
    credits_per_month: p.grant,
    used_this_period: p.used,
    adj_this_period: p.adjustments,
  };
}

export function createLedgerBilling(opts: LedgerBillingOptions): { port: BillingPort; jobs: BillingJobs } {
  const { db } = opts;
  const product = opts.product ?? "default";
  const plans = opts.plans ?? defaultPlanCatalog;
  /** A plan the catalog does not know is its fallback plan, as everywhere else. */
  const tierOf = (plan: string | null | undefined): PricingTier => plans.get(plan) ?? plans.fallback;
  const clock = opts.now ?? (() => new Date());
  const ids = new Remembered<string>();
  const started = new Remembered<true>();
  const emit = opts.emit ?? emitBillingEvent;
  const buckets = new RateBuckets(emit);

  /** The ledger's id for the host's account; an account billing has not been told about is an error. */
  async function resolve(account_id: string): Promise<string> {
    const known = ids.get(account_id);
    if (known) return known;
    const found = await findAccount(db, product, account_id);
    if (!found) throw new AccountNotFound(account_id);
    ids.set(account_id, found.id);
    return found.id;
  }

  async function onAccount<T>(account_id: string, fn: (id: string) => Promise<T>): Promise<T> {
    const id = await resolve(account_id);
    try {
      return await fn(id);
    } catch (e) {
      if (!(e instanceof AccountNotFound)) throw e;
      ids.delete(account_id);
      // An account that was started over is a new one under the same name, and what was asked has not been done: if the
      // ledger has one under another id now, ask again of that.
      const current = await findAccount(db, product, account_id);
      if (!current || current.id === id) throw e;
      ids.set(account_id, current.id);
      return fn(current.id);
    }
  }

  /** The plan limits come from, with the catalog's fallback plan when the account or its plan cannot be read. */
  async function tierFor(account_id: string): Promise<PricingTier> {
    try {
      return tierOf((await onAccount(account_id, (id) => getAccount(db, id))).plan);
    } catch {
      return plans.fallback;
    }
  }

  const port: BillingPort = {
    async authorize({ account_id, estimate_credits }) {
      const now = clock();
      // Credits are whole in the ledger, so an estimate is rounded up: a balance of whole credits covers it exactly when it covers the fraction.
      const need = Number.isNaN(estimate_credits) ? 0 : Math.min(Number.MAX_SAFE_INTEGER, Math.max(0, Math.ceil(estimate_credits)));
      return onAccount(account_id, async (id) => {
        if ((await authorizeCredits(db, { account_id: id, credits: need, now })).allowed) return { allowed: true as const };

        const view = await walletView(db, id, now);
        const tier = tierOf(view.plan);
        if (unlimited(tier)) return { allowed: true as const };
        const used = view.effective_grant - view.balance;
        const overage = used + Math.max(0, estimate_credits) - view.effective_grant;
        const hint = upgradeHint(plans, tier);
        if (opts.soft ?? process.env.BILLING_SOFT_LIMITS === "1") {
          console.warn(`[wallet] would refuse — ${tier.label} effective grant ${view.effective_grant.toLocaleString()} (base ${view.grant.toLocaleString()} + adj ${view.adjustments.toLocaleString()}), used ${used.toLocaleString()}, estimate ${estimate_credits.toLocaleString()} → over by ${overage.toLocaleString()}.${hint}`);
          return { allowed: true as const };
        }
        void emit({
          type: "balance.exhausted", account_id, plan_slug: tier.slug, plan_label: tier.label,
          used, effective_grant: view.effective_grant, base_grant: view.grant, adjustments: view.adjustments,
          estimate: estimate_credits, overage, upgrade_hint: hint,
        });
        return {
          allowed: false as const,
          reason: "insufficient_credits" as const,
          message: `Your ${tier.label} wallet is exhausted. Used ${used.toLocaleString()} of ${view.effective_grant.toLocaleString()} effective credits this period; this run would add ~${estimate_credits.toLocaleString()} more.${hint}`,
        };
      });
    },

    async acquireRate({ account_id, dimension, weight }) {
      return buckets.acquire(account_id, dimension, weight ?? 1, await tierFor(account_id));
    },

    price(input) {
      return meterRun(input);
    },

    async recordUsage(usage) {
      try {
        // A run's cost is rounded up like the meter does; a usage charge is rounded and never below one, as the wallet charges it.
        const credits = usage.kind === "run" ? Math.ceil(usage.credits) : Math.max(1, Math.round(usage.credits));
        if (!Number.isFinite(credits) || credits <= 0) return;
        // A charge that arrives with no key is still charged; it just cannot be recognised if it comes again.
        const key = `${usage.kind}:${usage.idempotency_key || randomUUID()}`;
        const event = usageEventOf(usage);
        if (usage.detail !== undefined && event === null) console.warn(`[billing] what the meter worked out for ${key} could not be used, so the charge is made without an event`);
        const now = clock();
        await onAccount(usage.account_id, async (id) => {
          let r;
          try {
            r = await draw(db, { account_id: id, key, credits, kind: "usage", now, event });
          } catch (e) {
            // An event the ledger will not keep must not cost the charge; nothing was written, so the charge goes ahead without it.
            if (!event || !(e instanceof InvalidUsageEvent)) throw e;
            console.warn(`[billing] usage event for ${key} was not kept, the charge was made without it:`, e.message);
            r = await draw(db, { account_id: id, key, credits, kind: "usage", now });
          }
          if (r.duplicate || r.shortfall <= 0) return;
          if (unlimited(tierOf((await getAccount(db, id)).plan))) return;
          void emit({ type: "balance.overdrawn", account_id: usage.account_id, balance_before: r.balance_after + r.credits, cost: credits });
        });
      } catch (e) {
        if (opts.reportFailures) throw e;
        console.warn(`[billing] recordUsage(${usage.kind}) failed:`, (e as Error).message);
      }
    },

    async state({ account_id }) {
      const view = await onAccount(account_id, (id) => walletView(db, id, clock()));
      const tier = tierOf(view.plan);
      if (unlimited(tier)) {
        const grant = tier.monthly_grant_credits;
        return { tier_slug: tier.slug, monthly_grant_credits: grant, adjustments_credits: 0, effective_grant_credits: grant, used_credits: 0, pct_used: 0, state: "ok", source: "column", available_credits: -1 } satisfies WalletState;
      }
      const pct = view.effective_grant <= 0 ? 100 : Math.min(100, Math.max(0, Math.round(((view.effective_grant - view.balance) / view.effective_grant) * 100)));
      return {
        tier_slug: tier.slug,
        monthly_grant_credits: view.grant,
        adjustments_credits: view.adjustments,
        effective_grant_credits: view.effective_grant,
        used_credits: view.used,
        pct_used: pct,
        state: pct >= 100 ? "blocked" : pct >= 80 ? "warn" : "ok",
        // There is no column: the numbers are read from the account's grants.
        source: "column",
        available_credits: Math.max(0, view.balance),
      } satisfies WalletState;
    },

    async grant({ account_id, credits, reason, idempotency_key }) {
      if (credits === 0) return;
      const key = `grant:${idempotency_key || randomUUID()}`;
      await onAccount(account_id, async (id) => {
        if (credits > 0) await grantCredits(db, { account_id: id, key, source: reason, credits, now: clock() });
        else await draw(db, { account_id: id, key, credits: -credits, kind: "adjustment", now: clock() });
      });
    },

    async applyPlan({ account_id, plan, new_cycle, idempotency_key }) {
      const tier = plans.get(plan);
      if (!tier) return false;
      const key = `plan:${idempotency_key || randomUUID()}`;
      await onAccount(account_id, (id) => setPlan(db, { account_id: id, key, plan: tier.slug, credits: cycleCredits(tier), new_cycle, now: clock() }));
      return true;
    },

    async parity({ account_id }) {
      return toParity(await onAccount(account_id, (id) => parityOf(db, id, clock())));
    },

    async periodStart({ account_id }) {
      return onAccount(account_id, (id) => periodStartOf(db, id, clock()));
    },

    async ensureAccount({ account_id, plan }) {
      if (started.get(account_id)) return;
      const tier = tierOf(plan);
      const now = clock();
      const opened = await openAccount(db, { product, external_id: account_id, plan: { name: tier.slug, credits: cycleCredits(tier), started_at: now }, now });
      ids.set(account_id, opened.id);
      started.set(account_id, true);
    },
  };

  const jobs: BillingJobs = {
    async renewGrants(now) {
      const r = await renew(db, { now: now ?? clock(), product });
      for (const f of r.failed) console.warn(`[billing] renewing ${f.external_id} failed: ${f.message}`);
      return { examined: r.examined, reset: r.renewed, skipped: r.examined - r.renewed - r.failed.length, errored: r.failed.length };
    },

    async reconcile() {
      const now = clock();
      const drifts: Array<{ account_id: string; column: number | null; derived: number; delta: number }> = [];
      let examined = 0;
      let errored = 0;
      for (let after: string | undefined; ; ) {
        const page = await listAccounts(db, { product, after, limit: opts.pageSize });
        if (page.length === 0) break;
        for (const account of page) {
          examined += 1;
          try {
            const p = toParity(await parityOf(db, account.id, now));
            if (!p.drift) continue;
            drifts.push({ account_id: account.external_id, column: p.column_balance, derived: p.derived_balance, delta: p.delta });
            await emit({
              type: "balance.drifted", account_id: account.external_id, column: p.column_balance, derived: p.derived_balance, delta: p.delta,
              grant: p.credits_per_month, adjustments: p.adj_this_period, used: p.used_this_period,
            });
          } catch (e) {
            errored += 1;
            console.warn(`[billing] reconciling ${account.external_id} failed:`, (e as Error).message);
          }
        }
        after = page[page.length - 1]!.id;
      }
      return { examined, drifted: drifts.length, errored, drifts };
    },
  };

  return { port, jobs };
}
