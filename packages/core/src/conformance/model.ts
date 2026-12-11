/**
 * The billing port in memory, as a reference: an account is a list of timed entries and every balance
 * is worked out by replaying them. It shows the conformance suite asks for a contract and not for
 * today's wallet, and keeps that contract tested where there is no database.
 */
import { DEFAULT_PERSONAL_TIER, defaultPlanCatalog, isConcurrentDimension, isUnlimited, judgeQuota, tierBySlug, type TierSlug } from "../index.js";
import { emitBillingEvent } from "../events.js";
import type { BillingJobs, BillingPort, ParityResult, UsageRecord, WalletState } from "../port.js";
import type { KeptEvent } from "./suite.js";

const CYCLE_MS = 30 * 24 * 60 * 60 * 1000;

/** The contract's event for a charge: nothing unless the meter's own figures are money, and whole micro-dollars when they are. */
function eventOf(u: UsageRecord, credits: number): KeptEvent | null {
  const d = u.detail;
  if (!d) return null;
  const micros = (usd: unknown) => (typeof usd === "number" && Number.isFinite(usd) && usd >= 0 ? Math.round(usd * 1_000_000) : null);
  const vendor = micros(d.meter.vendor_usd);
  const price = micros(d.meter.cost_usd);
  if (vendor === null || price === null || !d.meter.price_source) return null;
  return {
    meter: u.kind === "run" ? "run" : u.meter_sku, model: d.model ?? null, rate_card: d.meter.rate_card ?? null, price_source: d.meter.price_source, credits,
    vendor_usd_micros: vendor, price_usd_micros: price, margin_usd_micros: price - vendor, quantities: { ...d.quantities },
    dimensions: Object.fromEntries(Object.entries(d.dimensions ?? {}).filter((e): e is [string, string] => typeof e[1] === "string" && e[1] !== "")),
  };
}

type Entry =
  | { at: Date; kind: "plan"; credits: number }
  /** A top-up, refund or promo; negative takes credits back. */
  | { at: Date; kind: "credit"; credits: number }
  | { at: Date; kind: "usage"; credits: number };

interface Account {
  plan: TierSlug;
  /** The plan's grant as of the last plan change: what the next renewal gives. */
  grant: number;
  entries: Entry[];
  /** How far the stored balance has drifted from what the entries add up to. */
  skew: number;
  keys: Set<string>;
}

/**
 * What the entries add up to. A plan entry drops the unspent plan grant and any debt and brings a new
 * grant; credits clear debt before they are kept; spending takes the plan grant first, and credits taken
 * back (a refund, a clawback) come off what was bought first.
 */
function replay(entries: readonly Entry[]): number {
  let lots: Array<{ plan: boolean; left: number }> = [];
  let debt = 0;
  const spend = (credits: number, takenBack = false) => {
    let need = credits;
    const plan = lots.filter((l) => l.plan);
    const bought = lots.filter((l) => !l.plan);
    for (const lot of takenBack ? [...bought, ...plan] : [...plan, ...bought]) {
      const take = Math.min(need, lot.left);
      lot.left -= take;
      need -= take;
    }
    debt += need;
  };
  for (const e of [...entries].sort((a, b) => a.at.getTime() - b.at.getTime())) {
    if (e.kind === "plan") {
      lots = lots.filter((l) => !l.plan);
      debt = 0;
      lots.push({ plan: true, left: e.credits });
    } else if (e.kind === "usage") {
      spend(e.credits);
    } else if (e.credits < 0) {
      spend(-e.credits, true);
    } else {
      const repaid = Math.min(debt, e.credits);
      debt -= repaid;
      if (e.credits > repaid) lots.push({ plan: false, left: e.credits - repaid });
    }
  }
  return lots.reduce((sum, l) => sum + l.left, 0) - debt;
}

const periodStartOf = (a: Account): Date =>
  a.entries.filter((e) => e.kind === "plan").reduce((latest, e) => (e.at > latest ? e.at : latest), new Date(0));

const sum = (entries: Entry[], kind: Entry["kind"], from: Date) =>
  entries.filter((e) => e.kind === kind && e.at >= from).reduce((total, e) => total + e.credits, 0);

function snapshot(a: Account): WalletState {
  const adjustments = sum(a.entries, "credit", periodStartOf(a));
  const effective = a.grant + adjustments;
  const used = effective - (replay(a.entries) + a.skew);
  const pct = effective <= 0 ? 100 : Math.min(100, Math.max(0, Math.round((used / effective) * 100)));
  return {
    tier_slug: a.plan, monthly_grant_credits: a.grant, adjustments_credits: adjustments, effective_grant_credits: effective,
    used_credits: Math.max(0, used), pct_used: pct, state: pct >= 100 ? "blocked" : pct >= 80 ? "warn" : "ok", source: "column",
    available_credits: Math.max(0, replay(a.entries) + a.skew),
  };
}

function parityOf(a: Account): ParityResult {
  const derived = replay(a.entries);
  const column = derived + a.skew;
  const start = periodStartOf(a);
  return {
    column_balance: column, derived_balance: derived, delta: column - derived, drift: Math.abs(column - derived) > 1,
    credits_per_month: a.grant, used_this_period: sum(a.entries, "usage", start), adj_this_period: sum(a.entries, "credit", start),
  };
}

export function createModel() {
  const accounts = new Map<string, Account>();
  const held = new Map<string, Array<{ at: number; weight: number }>>();
  const events = new Map<string, KeptEvent[]>();

  const need = (id: string): Account => {
    const a = accounts.get(id);
    if (!a) throw new Error(`unknown account ${id}`);
    return a;
  };

  function open(id: string, plan: TierSlug, startedAt: Date): void {
    const grant = tierBySlug(plan)!.monthly_grant_credits;
    accounts.set(id, { plan, grant, entries: [{ at: startedAt, kind: "plan", credits: grant }], skew: 0, keys: new Set() });
  }

  function record(u: UsageRecord, at: Date): void {
    const a = accounts.get(u.account_id);
    if (!a || !Number.isFinite(u.credits)) return;
    const credits = u.kind === "run" ? u.credits : Math.max(1, Math.round(u.credits));
    if (credits <= 0) return;
    const key = `${u.kind}:${u.idempotency_key}`;
    if (a.keys.has(key)) return;
    a.keys.add(key);
    const before = replay(a.entries) + a.skew;
    a.entries.push({ at, kind: "usage", credits });
    const event = eventOf(u, credits);
    if (event) events.set(u.account_id, [...(events.get(u.account_id) ?? []), event]);
    if (before < credits) void emitBillingEvent({ type: "balance.overdrawn", account_id: u.account_id, balance_before: before, cost: credits });
  }

  const port: BillingPort = {
    async authorize({ account_id, estimate_credits }) {
      const a = need(account_id);
      if (replay(a.entries) + a.skew >= estimate_credits) return { allowed: true };
      const view = snapshot(a);
      const tier = tierBySlug(a.plan)!;
      void emitBillingEvent({
        type: "balance.exhausted", account_id, plan_slug: a.plan, plan_label: tier.label, used: view.used_credits,
        effective_grant: view.effective_grant_credits, base_grant: a.grant, adjustments: view.adjustments_credits,
        estimate: estimate_credits, overage: Math.max(0, view.used_credits + estimate_credits - view.effective_grant_credits), upgrade_hint: "",
      });
      return { allowed: false, reason: "insufficient_credits", message: `Your ${tier.label} wallet is exhausted.` };
    },

    async acquireRate({ account_id, dimension, weight = 1, report_only }) {
      const a = need(account_id);
      const tier = tierBySlug(a.plan)!;
      const limit = tier.rate_limits[dimension] ?? -1;
      if (isUnlimited(limit)) return { allowed: true, release: () => {} };
      const key = `${account_id}|${dimension}${report_only ? "|report" : ""}`;
      const now = Date.now();
      const current = (held.get(key) ?? []).filter((h) => isConcurrentDimension(dimension) || h.at > now - 60_000);
      const load = current.reduce((total, h) => total + h.weight, 0);
      held.set(key, current);
      if (load + weight > limit) {
        if (!report_only) void emitBillingEvent({ type: "rate.limited", account_id, dimension, plan_label: tier.label, limit, load, weight });
        return { allowed: false, reason: "rate_limited", message: `Rate limit hit on ${dimension}.` };
      }
      const slot = { at: now, weight };
      current.push(slot);
      return { allowed: true, release: () => void (isConcurrentDimension(dimension) && held.set(key, (held.get(key) ?? []).filter((h) => h !== slot))) };
    },

    async quota({ account_id, name, used, adding }) {
      const { result, event } = judgeQuota(defaultPlanCatalog, tierBySlug(need(account_id).plan)!, account_id, { name, used, adding });
      if (event) void emitBillingEvent(event);
      return result;
    },

    price() {
      throw new Error("pricing is not modelled");
    },

    async recordUsage(usage) {
      record(usage, new Date());
    },

    async state({ account_id }) {
      return snapshot(need(account_id));
    },

    async grant({ account_id, credits, idempotency_key }) {
      const a = need(account_id);
      const key = `grant:${idempotency_key}`;
      if (a.keys.has(key) || !Number.isFinite(credits) || credits === 0) return;
      a.keys.add(key);
      a.entries.push({ at: new Date(), kind: "credit", credits });
    },

    async applyPlan({ account_id, plan, new_cycle, idempotency_key }) {
      const a = need(account_id);
      const tier = tierBySlug(plan);
      if (!tier) return false;
      if (idempotency_key !== undefined) {
        if (a.keys.has(`plan:${idempotency_key}`)) return true;
        a.keys.add(`plan:${idempotency_key}`);
      }
      a.plan = tier.slug;
      a.grant = tier.monthly_grant_credits;
      if (new_cycle) a.entries.push({ at: new Date(), kind: "plan", credits: a.grant });
      return true;
    },

    async parity({ account_id }) {
      return parityOf(need(account_id));
    },

    async periodStart({ account_id }) {
      return periodStartOf(need(account_id));
    },

    async ensureAccount({ account_id, plan }) {
      if (accounts.has(account_id)) return;
      open(account_id, (tierBySlug(plan) ?? tierBySlug(DEFAULT_PERSONAL_TIER)!).slug, new Date());
    },
  };

  const jobs: BillingJobs = {
    async renewGrants(now = new Date()) {
      let reset = 0;
      for (const a of accounts.values()) {
        const start = periodStartOf(a);
        const cycles = Math.floor((now.getTime() - start.getTime()) / CYCLE_MS);
        if (cycles < 1) continue;
        a.entries.push({ at: new Date(start.getTime() + cycles * CYCLE_MS), kind: "plan", credits: a.grant });
        reset += 1;
      }
      return { examined: accounts.size, reset, skipped: accounts.size - reset, errored: 0 };
    },

    async reconcile() {
      const drifts: Array<{ account_id: string; column: number | null; derived: number; delta: number }> = [];
      for (const [id, a] of accounts) {
        const p = parityOf(a);
        if (!p.drift) continue;
        drifts.push({ account_id: id, column: p.column_balance, derived: p.derived_balance, delta: p.delta });
        await emitBillingEvent({
          type: "balance.drifted", account_id: id, column: p.column_balance, derived: p.derived_balance, delta: p.delta,
          grant: p.credits_per_month, adjustments: p.adj_this_period, used: p.used_this_period,
        });
      }
      return { examined: accounts.size, drifted: drifts.length, errored: 0, drifts };
    },
  };

  return {
    port,
    jobs,
    open,
    /** A run that completed at `at`, for a harness to arrange history. */
    usageAt: (id: string, credits: number, at: Date) => record({ kind: "run", account_id: id, idempotency_key: `${at.getTime()}:${Math.random()}`, credits }, at),
    creditAt: (id: string, credits: number, at: Date) => void need(id).entries.push({ at, kind: "credit", credits }),
    skew: (id: string, credits: number) => void (need(id).skew += credits),
    /** The events kept for an account, oldest first. */
    eventsOf: (id: string): KeptEvent[] => events.get(id) ?? [],
    clear: () => {
      accounts.clear();
      held.clear();
      events.clear();
    },
  };
}
