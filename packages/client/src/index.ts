/**
 * A client for the billing service. It implements the billing port, so code written against `BillingPort` (the ledger in the
 * same process) works over HTTP by swapping this in. It uses `fetch` and nothing from Node, so it runs in a browser, a worker
 * or a server.
 *
 * Failure follows the port. `recordUsage` never rejects: work that has already happened must not fail because billing was
 * down, so it retries under the same key and then hands the error to `onUsageError`. `grant` rejects, so a payment is retried
 * and not lost. `authorize`, `acquireRate` and `quota` throw when the service cannot be reached, unless `failOpen` says to
 * let the call through.
 */
import {
  METER_CONSTANTS,
  meterRun,
  setModelPriceCatalog,
  type AuthorizeInput,
  type AuthorizeResult,
  type BillingPort,
  type GrantInput,
  type MeterConfig,
  type MeterInput,
  type MeterResult,
  type ModelPrice,
  type ParityResult,
  type PlanInput,
  type PricingTier,
  type QuotaInput,
  type QuotaResult,
  type RateInput,
  type RateResult,
  type UsageRecord,
  type WalletState,
} from "@pub/core";
import type { UsageReport } from "@pub/core/ledger";

/** The service answered, and the answer was an error. */
export class BillingApiError extends Error {
  constructor(
    readonly status: number,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "BillingApiError";
  }
}

/** The service could not be reached, or did not answer in time. */
export class BillingUnavailableError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = "BillingUnavailableError";
  }
}

/** Is this an error of the service being down or broken, as opposed to a request it understood and refused? */
export const isUnavailable = (e: unknown): boolean => e instanceof BillingUnavailableError || (e instanceof BillingApiError && e.status >= 500);

export interface BillingClientOptions {
  /** Where the service is, such as `https://billing.example.com`. */
  baseUrl: string;
  /** The product's API key. */
  apiKey: string;
  /** Defaults to the global `fetch`. */
  fetch?: typeof fetch;
  /** How long one request may take. Default 10 seconds. */
  timeoutMs?: number;
  /** Extra tries after a network failure or a 5xx, for calls that are safe to repeat. Default 2. */
  retries?: number;
  /** What `authorize`, `acquireRate` and `quota` do when the service is down: let the call through. Default false, which throws. */
  failOpen?: boolean;
  /** Told about a usage record that could not be sent after the retries. Without it the failure is a console warning. */
  onUsageError?: (error: unknown, usage: UsageRecord) => void;
}

/** A call to be priced and charged by the service in one go: tokens in, credits charged. */
export interface MeteredUsage {
  account_id: string;
  idempotency_key: string;
  /** Default "run". A "usage" charge also needs `meter_sku`. */
  kind?: "run" | "usage";
  meter_sku?: string;
  model_id: string;
  input_tokens: number;
  output_tokens: number;
  cache_read_tokens?: number;
  cache_write_tokens?: number;
  /** When the call happened, which decides the price in force. Default now. */
  at?: Date;
  /** Who and what it was for, to group the usage report by. */
  dimensions?: Record<string, string>;
}

export interface UsageEventRecord {
  id: string;
  account_id: string;
  occurred_at: string;
  meter: string;
  model: string | null;
  rate_card: string | null;
  price_source: string;
  credits: number;
  vendor_usd_micros: number;
  price_usd_micros: number;
  margin_usd_micros: number;
  quantities: Record<string, number>;
  dimensions: Record<string, string>;
  ref: Record<string, unknown> | null;
}

export interface UsageReportQuery {
  since?: Date;
  until?: Date;
  /** One account, by your id for it. */
  account?: string;
  meter?: string;
  model?: string;
  price_source?: string;
  rate_card?: string;
  /** meter, model, price_source, rate_card, account, day or dimension:<name>. */
  group_by?: string;
  quantities?: string[];
  limit?: number;
}

export interface BillingClient extends BillingPort {
  /** Reads the price book and the margin from the service, so `price` answers as the service would. Call it at start and now and then. */
  syncPrices(): Promise<{ models: number }>;
  plans(): Promise<{ plans: PricingTier[]; fallback: string }>;
  /** Sends the tokens of a call and lets the service price and charge it. Unlike `recordUsage`, it rejects on failure. */
  recordMetered(usage: MeteredUsage): Promise<{ credits: number; priced: MeterResult }>;
  usageEvents(account_id: string, opts?: { limit?: number; before?: Date }): Promise<UsageEventRecord[]>;
  usageReport(query?: UsageReportQuery): Promise<UsageReport>;
  /** The product the API key belongs to. A cheap way to check that the URL and the key are right. */
  whoami(): Promise<{ product: string }>;
  /** Is the service up, and its database reachable? */
  ready(): Promise<boolean>;
}

const enc = encodeURIComponent;
const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
const uuid = () => globalThis.crypto.randomUUID();

/** JSON has no NaN or infinity. NaN goes as null, which the service reads as "not a number", and infinity as the largest number. */
const wire = (n: number): number | null => (Number.isNaN(n) ? null : n === Infinity ? Number.MAX_VALUE : n === -Infinity ? -Number.MAX_VALUE : n);

async function readError(res: Response): Promise<BillingApiError> {
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    return new BillingApiError(res.status, "http_error", `the billing service answered ${res.status}`);
  }
  const e = (body as { error?: { code?: unknown; message?: unknown; details?: unknown } } | null)?.error;
  return new BillingApiError(res.status, typeof e?.code === "string" ? e.code : "http_error", typeof e?.message === "string" ? e.message : `the billing service answered ${res.status}`, e?.details);
}

export function createBillingClient(opts: BillingClientOptions): BillingClient {
  const fetchImpl = opts.fetch ?? globalThis.fetch?.bind(globalThis);
  if (!fetchImpl) throw new Error("there is no global fetch: pass one as the `fetch` option");
  const base = opts.baseUrl.replace(/\/+$/, "");
  const timeoutMs = opts.timeoutMs ?? 10_000;
  const retries = opts.retries ?? 2;
  const headers = { authorization: `Bearer ${opts.apiKey}`, "content-type": "application/json", accept: "application/json" };
  let meter: MeterConfig = METER_CONSTANTS;
  /** Slots being given back, so the next request for one waits for them and does not count them as held. */
  const releasing = new Set<Promise<unknown>>();

  /** `safe` says the call can be sent again after a failure: it is a read, or it carries a key that makes a repeat harmless. */
  async function call<T>(method: string, path: string, req: { body?: unknown; safe?: boolean } = {}): Promise<T> {
    const attempts = (req.safe ? retries : 0) + 1;
    let last: unknown;
    for (let i = 0; i < attempts; i++) {
      if (i > 0) await sleep(Math.min(2000, 100 * 2 ** (i - 1)));
      let res: Response;
      try {
        res = await fetchImpl(`${base}${path}`, {
          method,
          headers,
          body: req.body === undefined ? undefined : JSON.stringify(req.body),
          signal: AbortSignal.timeout(timeoutMs),
        });
      } catch (e) {
        last = new BillingUnavailableError(`the billing service could not be reached: ${(e as Error).message}`, { cause: e });
        continue;
      }
      if (res.ok) return (res.status === 204 ? undefined : await res.json()) as T;
      const error = await readError(res);
      if (res.status >= 500) {
        last = error;
        continue;
      }
      throw error;
    }
    throw last;
  }

  const account = (id: string) => `/v1/accounts/${enc(id)}`;

  return {
    async authorize({ account_id, estimate_credits }: AuthorizeInput): Promise<AuthorizeResult> {
      try {
        return await call<AuthorizeResult>("POST", `${account(account_id)}/authorize`, { body: { estimate_credits: wire(estimate_credits) }, safe: true });
      } catch (e) {
        if (opts.failOpen && isUnavailable(e)) return { allowed: true };
        throw e;
      }
    },

    async acquireRate({ account_id, dimension, weight, report_only }: RateInput): Promise<RateResult> {
      await Promise.allSettled([...releasing]);
      try {
        const r = await call<{ allowed: boolean; message?: string; lease_id?: string }>("POST", `${account(account_id)}/rate`, { body: { dimension, weight, report_only } });
        if (!r.allowed) return { allowed: false, reason: "rate_limited", message: r.message ?? "rate limited" };
        let released = false;
        return {
          allowed: true,
          release: () => {
            if (released || !r.lease_id) return;
            released = true;
            const p: Promise<unknown> = call("DELETE", `/v1/leases/${enc(r.lease_id)}`, { safe: true })
              .catch(() => {})
              .finally(() => releasing.delete(p));
            releasing.add(p);
          },
        };
      } catch (e) {
        if (opts.failOpen && isUnavailable(e)) return { allowed: true, release: () => {} };
        throw e;
      }
    },

    async quota({ account_id, name, used, adding }: QuotaInput): Promise<QuotaResult> {
      try {
        const body = { name, used: wire(used), adding: adding === undefined ? undefined : wire(adding) };
        return await call<QuotaResult>("POST", `${account(account_id)}/quota`, { body, safe: true });
      } catch (e) {
        if (opts.failOpen && isUnavailable(e)) return { allowed: true };
        throw e;
      }
    },

    price: (input: MeterInput): MeterResult => meterRun(input, undefined, meter),

    async recordUsage(usage: UsageRecord): Promise<void> {
      try {
        // Not a number of credits: nothing to charge, as the port says. JSON could not carry it anyway.
        if (!Number.isFinite(usage.credits)) return;
        // One key for every try, so a charge that was sent and not answered is not charged twice.
        const idempotency_key = usage.idempotency_key || uuid();
        const body =
          usage.kind === "run"
            ? { kind: "run", idempotency_key, credits: usage.credits, detail: usage.detail }
            : { kind: "usage", idempotency_key, credits: usage.credits, cost_usd: usage.cost_usd, meter_sku: usage.meter_sku, ref: usage.ref, detail: usage.detail };
        await call("POST", `${account(usage.account_id)}/usage`, { body, safe: true });
      } catch (e) {
        try {
          if (opts.onUsageError) opts.onUsageError(e, usage);
          else console.warn(`[billing] recordUsage(${usage.kind}) failed:`, (e as Error).message);
        } catch {
          // A handler that fails must not turn a billing failure into a failure of the work.
        }
      }
    },

    state: ({ account_id }): Promise<WalletState> => call("GET", `${account(account_id)}/state`, { safe: true }),

    async grant(input: GrantInput): Promise<void> {
      await call("POST", `${account(input.account_id)}/grants`, {
        body: { credits: wire(input.credits), reason: input.reason, idempotency_key: input.idempotency_key || uuid(), ref: input.ref },
        safe: true,
      });
    },

    async applyPlan(input: PlanInput): Promise<boolean> {
      try {
        // A key is made when there is none, so a repeat after a lost answer is not a second request.
        await call("PUT", `${account(input.account_id)}/plan`, { body: { plan: input.plan, new_cycle: input.new_cycle, idempotency_key: input.idempotency_key || uuid() }, safe: true });
        return true;
      } catch (e) {
        if (e instanceof BillingApiError && e.code === "unknown_plan") return false;
        throw e;
      }
    },

    parity: ({ account_id }): Promise<ParityResult> => call("GET", `${account(account_id)}/parity`, { safe: true }),

    async periodStart({ account_id }): Promise<Date> {
      return new Date((await call<{ period_start: string }>("GET", `${account(account_id)}/period`, { safe: true })).period_start);
    },

    async ensureAccount({ account_id, plan }): Promise<void> {
      await call("POST", "/v1/accounts", { body: { account_id, plan }, safe: true });
    },

    async syncPrices() {
      const r = await call<{ prices: ModelPrice[]; meter: { usd_per_credit: number; margin_multiplier: number } }>("GET", "/v1/prices", { safe: true });
      setModelPriceCatalog(r.prices);
      meter = { USD_PER_CREDIT: r.meter.usd_per_credit, MARGIN_MULTIPLIER: r.meter.margin_multiplier };
      return { models: r.prices.length };
    },

    plans: () => call("GET", "/v1/plans", { safe: true }),

    async recordMetered(usage: MeteredUsage) {
      const { account_id, idempotency_key, kind = "run", meter_sku, at, ...metered } = usage;
      const r = await call<{ credits: number; priced: MeterResult }>("POST", `${account(account_id)}/usage`, {
        body: { kind, idempotency_key, meter_sku, metered: { ...metered, at: at?.toISOString() } },
        safe: true,
      });
      return { credits: r.credits, priced: r.priced };
    },

    async usageEvents(account_id, o = {}) {
      const q = new URLSearchParams();
      if (o.limit !== undefined) q.set("limit", String(o.limit));
      if (o.before) q.set("before", o.before.toISOString());
      const r = await call<{ events: UsageEventRecord[] }>("GET", `${account(account_id)}/usage${q.size ? `?${q}` : ""}`, { safe: true });
      return r.events;
    },

    usageReport(query = {}) {
      const q = new URLSearchParams();
      for (const [k, v] of Object.entries(query)) {
        if (v === undefined) continue;
        q.set(k, v instanceof Date ? v.toISOString() : Array.isArray(v) ? v.join(",") : String(v));
      }
      return call("GET", `/v1/usage/report${q.size ? `?${q}` : ""}`, { safe: true });
    },

    whoami: () => call("GET", "/v1/whoami", { safe: true }),

    async ready() {
      try {
        const res = await fetchImpl(`${base}/readyz`, { signal: AbortSignal.timeout(timeoutMs) });
        return res.ok;
      } catch {
        return false;
      }
    },
  };
}

export type { AuthorizeResult, BillingPort, MeterInput, MeterResult, PricingTier, QuotaResult, RateResult, UsageRecord, WalletState } from "@pub/core";
