/**
 * The HTTP API. Each route is one call of the billing port on the ledger, in the namespace of the product whose API key was
 * sent: two products never see each other's accounts. Routes say what they need (a product key or the admin key) where
 * they are declared, so there is no route that is open by leaving something out.
 */
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { createMiddleware } from "hono/factory";
import { z } from "zod";
import {
  FALLBACK_MODEL_PRICE,
  METER_CONSTANTS,
  defaultPlanCatalog,
  emitBillingEvent,
  isConcurrentDimension,
  meterRun,
  modelPriceCatalog,
  type BillingEvent,
  type BillingJobs,
  type BillingPort,
  type MeterResult,
  type PlanCatalog,
  type ReconcileSummary,
  type RenewalSummary,
  type UsageDetail,
  type UsageRecord,
} from "@pub/core";
import {
  AccountNotFound,
  createLedgerBilling,
  findAccount,
  importAccount,
  listUsage,
  usageReport,
  type LedgerDb,
  type UsageEvent,
  type UsageGroupBy,
} from "@pub/core/ledger";
import { bearerToken, identify, type Credentials } from "./auth.js";
import { ApiError, describeError } from "./errors.js";
import { Leases } from "./leases.js";
import { defaultLog, type Log } from "./log.js";

type Env = { Variables: { product: string } };

export interface AppDeps {
  db: LedgerDb;
  credentials: Credentials;
  /** The plans accounts can be on. Defaults to the catalog the code was extracted with. */
  plans?: PlanCatalog;
  /** The clock every call reads. Tests move it. */
  now?: () => Date;
  /** How long a slot for a call in flight is held before it is given back on its own. Default 30 minutes. */
  leaseTtlMs?: number;
  maxBodyBytes?: number;
  /** Let a request through that would be refused, and warn instead. */
  soft?: boolean;
  log?: Log;
}

export interface BillingApp {
  app: Hono;
  /** The scheduled work of every product, for a timer to run and for an operator to run by hand. */
  jobs: {
    renewGrants(now?: Date): Promise<Record<string, RenewalSummary>>;
    reconcile(): Promise<Record<string, ReconcileSummary>>;
  };
  /** The billing of one product, as the routes use it. */
  billing(product: string): { port: BillingPort; jobs: BillingJobs };
  close(): void;
}

const id = z.string().min(1).max(200);
const key = z.string().min(1).max(200);
const planName = z.string().min(1).max(64);
const credits = z.number().finite();
const nonNegative = z.number().finite().min(0);
const day = z.string().datetime({ offset: true });
const PRODUCT = /^[a-z0-9][a-z0-9_-]{0,63}$/;

const ensureBody = z.object({ account_id: id, plan: planName });
/** `null` is how a client says "not a number" (JSON has no NaN), which the port reads as nothing to ask for. */
const authorizeBody = z.object({ estimate_credits: z.number().nullable() });
const rateBody = z.object({
  dimension: z.string().min(1).max(64),
  weight: z.number().finite().positive().optional(),
  report_only: z.boolean().optional(),
  ttl_seconds: z.number().int().min(1).max(86_400).optional(),
});
/** `null` is "not a number", as for `authorize`: the port refuses nothing on it. */
const quotaBody = z.object({ name: z.string().min(1).max(64), used: z.number().nullable(), adding: z.number().nullable().optional() });
const grantBody = z.object({ credits, reason: z.enum(["topup", "refund", "promo"]), idempotency_key: key, ref: z.record(z.unknown()).optional() });
const planBody = z.object({ plan: planName, new_cycle: z.boolean().optional(), idempotency_key: key.optional() });
const priceBody = z.object({
  account_id: id.optional(),
  model_id: id,
  input_tokens: nonNegative,
  output_tokens: nonNegative,
  cache_read_tokens: nonNegative.optional(),
  cache_write_tokens: nonNegative.optional(),
  at: day.optional(),
});
const meteredBody = priceBody.omit({ account_id: true }).extend({ dimensions: z.record(z.string()).optional() });
/** What the caller says the meter worked out. It is checked as an event is made, and one that does not hold up is left out. */
const detailBody = z.object({ model: z.string().max(200).optional(), quantities: z.record(z.unknown()).optional(), meter: z.record(z.unknown()), dimensions: z.record(z.unknown()).optional() });
const usageBody = z
  .object({
    kind: z.enum(["run", "usage"]),
    idempotency_key: key,
    credits: credits.optional(),
    metered: meteredBody.optional(),
    detail: detailBody.optional(),
    cost_usd: nonNegative.optional(),
    meter_sku: z.string().min(1).max(100).optional(),
    ref: z.record(z.unknown()).optional(),
  })
  .superRefine((v, ctx) => {
    if ((v.credits === undefined) === (v.metered === undefined)) ctx.addIssue({ code: "custom", path: ["credits"], message: "send either credits or metered, and not both" });
    if (v.metered && v.detail) ctx.addIssue({ code: "custom", path: ["detail"], message: "metered works out its own detail" });
    if (v.kind === "usage" && !v.meter_sku) ctx.addIssue({ code: "custom", path: ["meter_sku"], message: "a usage charge needs a meter_sku" });
  });
const importBody = z.object({
  product: z.string().regex(PRODUCT),
  external_id: id,
  plan: planName,
  plan_grant: z.number().int().min(0),
  cycle_start: day,
  balance: z.number().int(),
  adjustments: z.number().int(),
  used: z.number().int().min(0),
  now: day.optional(),
});
const eventsQuery = z.object({ limit: z.coerce.number().int().min(1).max(1000).optional(), before: day.optional() });
const reportQuery = z.object({
  since: day.optional(),
  until: day.optional(),
  account: id.optional(),
  meter: z.string().max(100).optional(),
  model: z.string().max(200).optional(),
  price_source: z.string().max(100).optional(),
  rate_card: z.string().max(200).optional(),
  group_by: z.string().max(100).optional(),
  quantities: z.string().max(400).optional(),
  limit: z.coerce.number().int().min(1).max(1000).optional(),
});

const eventOut = (e: UsageEvent, account_id: string) => ({
  id: e.id,
  account_id,
  occurred_at: e.occurred_at.toISOString(),
  meter: e.meter,
  model: e.model,
  rate_card: e.rate_card,
  price_source: e.price_source,
  credits: e.credits,
  vendor_usd_micros: e.vendor_usd_micros,
  price_usd_micros: e.price_usd_micros,
  margin_usd_micros: e.margin_usd_micros,
  quantities: e.quantities,
  dimensions: e.dimensions,
  ref: e.ref,
});

export function createApp(deps: AppDeps): BillingApp {
  const { db } = deps;
  const plans = deps.plans ?? defaultPlanCatalog;
  const log = deps.log ?? defaultLog;
  const leases = new Leases(deps.leaseTtlMs ?? 1_800_000);
  const products = [...new Set(deps.credentials.keys.values())];
  const instances = new Map<string, { port: BillingPort; jobs: BillingJobs }>();

  const billing = (product: string) => {
    let b = instances.get(product);
    if (!b) {
      b = createLedgerBilling({
        db,
        product,
        plans,
        now: deps.now,
        soft: deps.soft,
        // A failed charge is an error the caller is told about, so it can send it again under the same key.
        reportFailures: true,
        emit: (event: BillingEvent) => {
          log({ level: "info", msg: "billing event", product, ...event });
          return emitBillingEvent(event);
        },
      });
      instances.set(product, b);
    }
    return b;
  };

  const asProduct = createMiddleware<Env>(async (c, next) => {
    const who = identify(deps.credentials, bearerToken(c.req.header("authorization")));
    if (!who || who.kind !== "product") throw new ApiError(401, "unauthorized", "send a product API key as: Authorization: Bearer <key>");
    c.set("product", who.product);
    await next();
  });
  const asAdmin = createMiddleware(async (c, next) => {
    const who = identify(deps.credentials, bearerToken(c.req.header("authorization")));
    if (!who || who.kind !== "admin") throw new ApiError(401, "unauthorized", "send the admin key as: Authorization: Bearer <key>");
    await next();
  });

  async function json<S extends z.ZodTypeAny>(c: { req: { json(): Promise<unknown> } }, schema: S): Promise<z.infer<S>> {
    let raw: unknown;
    try {
      raw = await c.req.json();
    } catch {
      throw new ApiError(400, "invalid_json", "the body is not valid JSON");
    }
    return schema.parse(raw);
  }
  const accountOf = (c: { req: { param(name: string): string } }): string => id.parse(c.req.param("id"));

  const v1 = new Hono<Env>();

  v1.get("/whoami", asProduct, (c) => c.json({ product: c.get("product") }));
  v1.get("/plans", asProduct, (c) => c.json({ plans: plans.plans, fallback: plans.fallback.slug }));
  v1.get("/prices", asProduct, (c) =>
    c.json({
      prices: modelPriceCatalog(),
      fallback: FALLBACK_MODEL_PRICE,
      meter: { usd_per_credit: METER_CONSTANTS.USD_PER_CREDIT, margin_multiplier: METER_CONSTANTS.MARGIN_MULTIPLIER },
    }),
  );

  v1.post("/price", asProduct, async (c) => {
    const b = await json(c, priceBody);
    return c.json(meterRun({ account_id: b.account_id ?? "", model_id: b.model_id, input_tokens: b.input_tokens, output_tokens: b.output_tokens, cache_read_tokens: b.cache_read_tokens, cache_write_tokens: b.cache_write_tokens, at: b.at ? new Date(b.at) : undefined }));
  });

  v1.post("/accounts", asProduct, async (c) => {
    const b = await json(c, ensureBody);
    await billing(c.get("product")).port.ensureAccount({ account_id: b.account_id, plan: b.plan });
    return c.json({ account_id: b.account_id });
  });

  v1.get("/accounts/:id/state", asProduct, async (c) => c.json(await billing(c.get("product")).port.state({ account_id: accountOf(c) })));
  v1.get("/accounts/:id/period", asProduct, async (c) => {
    const start = await billing(c.get("product")).port.periodStart({ account_id: accountOf(c) });
    return c.json({ period_start: start.toISOString() });
  });
  v1.get("/accounts/:id/parity", asProduct, async (c) => c.json(await billing(c.get("product")).port.parity({ account_id: accountOf(c) })));

  v1.post("/accounts/:id/authorize", asProduct, async (c) => {
    const b = await json(c, authorizeBody);
    return c.json(await billing(c.get("product")).port.authorize({ account_id: accountOf(c), estimate_credits: b.estimate_credits ?? Number.NaN }));
  });

  v1.post("/accounts/:id/rate", asProduct, async (c) => {
    const b = await json(c, rateBody);
    const product = c.get("product");
    const r = await billing(product).port.acquireRate({ account_id: accountOf(c), dimension: b.dimension, weight: b.weight, report_only: b.report_only });
    if (!r.allowed) return c.json({ allowed: false, reason: r.reason, message: r.message });
    // A slot for a call in flight is given back with a lease; a window of calls in a minute needs nothing given back.
    if (!isConcurrentDimension(b.dimension)) return c.json({ allowed: true });
    const lease = leases.open(product, r.release, b.ttl_seconds === undefined ? undefined : b.ttl_seconds * 1000);
    return c.json({ allowed: true, lease_id: lease.id, expires_at: lease.expires_at.toISOString() });
  });
  v1.post("/accounts/:id/quota", asProduct, async (c) => {
    const b = await json(c, quotaBody);
    const adding = b.adding === null ? Number.NaN : b.adding;
    return c.json(await billing(c.get("product")).port.quota({ account_id: accountOf(c), name: b.name, used: b.used ?? Number.NaN, adding }));
  });
  v1.delete("/leases/:lease_id", asProduct, (c) => {
    leases.release(c.get("product"), c.req.param("lease_id"));
    return c.body(null, 204);
  });

  v1.post("/accounts/:id/usage", asProduct, async (c) => {
    const b = await json(c, usageBody);
    const account_id = accountOf(c);
    let amount: number;
    let detail: UsageDetail | undefined;
    let priced: MeterResult | undefined;
    if (b.metered) {
      const m = b.metered;
      priced = meterRun({ account_id, model_id: m.model_id, input_tokens: m.input_tokens, output_tokens: m.output_tokens, cache_read_tokens: m.cache_read_tokens, cache_write_tokens: m.cache_write_tokens, at: m.at ? new Date(m.at) : undefined });
      amount = priced.cost_credits;
      const quantities: Record<string, number> = { input_tokens: m.input_tokens, output_tokens: m.output_tokens };
      if (m.cache_read_tokens !== undefined) quantities.cache_read_tokens = m.cache_read_tokens;
      if (m.cache_write_tokens !== undefined) quantities.cache_write_tokens = m.cache_write_tokens;
      detail = {
        model: m.model_id,
        quantities,
        meter: { vendor_usd: priced.vendor_usd, cost_usd: priced.cost_usd, price_source: priced.price_source, rate_card: priced.rate_card },
        dimensions: m.dimensions,
      };
    } else {
      amount = b.credits!;
      detail = b.detail as UsageDetail | undefined;
    }
    const usage: UsageRecord =
      b.kind === "run"
        ? { kind: "run", account_id, idempotency_key: b.idempotency_key, credits: amount, detail }
        : { kind: "usage", account_id, idempotency_key: b.idempotency_key, credits: amount, cost_usd: b.cost_usd, meter_sku: b.meter_sku!, ref: b.ref, detail };
    await billing(c.get("product")).port.recordUsage(usage);
    return c.json(priced ? { ok: true, credits: amount, priced } : { ok: true });
  });

  v1.post("/accounts/:id/grants", asProduct, async (c) => {
    const b = await json(c, grantBody);
    await billing(c.get("product")).port.grant({ account_id: accountOf(c), credits: b.credits, reason: b.reason, idempotency_key: b.idempotency_key, ref: b.ref });
    return c.json({ ok: true });
  });

  v1.put("/accounts/:id/plan", asProduct, async (c) => {
    const b = await json(c, planBody);
    const applied = await billing(c.get("product")).port.applyPlan({ account_id: accountOf(c), plan: b.plan, new_cycle: b.new_cycle, idempotency_key: b.idempotency_key });
    if (!applied) throw new ApiError(404, "unknown_plan", `no plan "${b.plan}": the plans are ${plans.plans.map((p) => p.slug).join(", ")}`);
    return c.json({ applied: true });
  });

  v1.get("/accounts/:id/usage", asProduct, async (c) => {
    const product = c.get("product");
    const external = accountOf(c);
    const row = await findAccount(db, product, external);
    if (!row) throw new AccountNotFound(external);
    const q = eventsQuery.parse(c.req.query());
    const events = await listUsage(db, row.id, { limit: q.limit, before: q.before ? new Date(q.before) : undefined });
    return c.json({ events: events.map((e) => eventOut(e, external)) });
  });

  v1.get("/usage/report", asProduct, async (c) => {
    const q = reportQuery.parse(c.req.query());
    const report = await usageReport(db, {
      product: c.get("product"),
      since: q.since ? new Date(q.since) : undefined,
      until: q.until ? new Date(q.until) : undefined,
      account: q.account,
      meter: q.meter,
      model: q.model,
      price_source: q.price_source,
      rate_card: q.rate_card,
      group_by: q.group_by as UsageGroupBy | undefined,
      quantities: q.quantities?.split(",").map((s) => s.trim()).filter(Boolean),
      limit: q.limit,
    });
    return c.json(report);
  });

  const jobs: BillingApp["jobs"] = {
    async renewGrants(at) {
      const out: Record<string, RenewalSummary> = {};
      for (const product of products) out[product] = await billing(product).jobs.renewGrants(at);
      return out;
    },
    async reconcile() {
      const out: Record<string, ReconcileSummary> = {};
      for (const product of products) out[product] = await billing(product).jobs.reconcile();
      return out;
    },
  };

  v1.post("/admin/import", asAdmin, async (c) => {
    const b = await json(c, importBody);
    return c.json(await importAccount(db, { ...b, cycle_start: new Date(b.cycle_start), now: b.now ? new Date(b.now) : undefined }));
  });
  v1.post("/admin/jobs/renew", asAdmin, async (c) => c.json(await jobs.renewGrants()));
  v1.post("/admin/jobs/reconcile", asAdmin, async (c) => c.json(await jobs.reconcile()));

  const app = new Hono();
  app.use("*", bodyLimit({ maxSize: deps.maxBodyBytes ?? 1_048_576, onError: (c) => c.json({ error: { code: "payload_too_large", message: "the request body is too large" } }, 413) }));
  app.use("*", async (c, next) => {
    const started = Date.now();
    await next();
    if (c.req.path === "/healthz" || c.req.path === "/readyz") return;
    log({ level: "info", msg: "request", method: c.req.method, path: c.req.path, status: c.res.status, ms: Date.now() - started });
  });
  app.get("/healthz", (c) => c.json({ ok: true }));
  app.get("/readyz", async (c) => {
    try {
      await db`select 1`;
      return c.json({ ok: true });
    } catch {
      return c.json({ ok: false }, 503);
    }
  });
  app.route("/v1", v1);
  app.onError((err, c) => {
    const { status, body, internal } = describeError(err);
    if (internal) log({ level: "error", msg: "request failed", method: c.req.method, path: c.req.path, error: err instanceof Error ? err.message : String(err) });
    if (status === 401) c.header("www-authenticate", 'Bearer realm="billing"');
    return c.json(body, status);
  });
  app.notFound((c) => c.json({ error: { code: "not_found", message: `no route for ${c.req.method} ${c.req.path}` } }, 404));

  return { app, jobs, billing, close: () => leases.close() };
}
