/**
 * The HTTP API against a real Postgres: who may call what, what each route does, and what it says when it cannot. Skipped
 * unless TEST_DATABASE_URL names a `*_test` database.
 */
import type { Hono } from "hono";
import type postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { meterRun } from "@pub/core";
import { connectLedgerTestDb, dbTestsEnabled, disconnectLedgerTestDb } from "@pub/core/testing";
import { createApp, type BillingApp } from "./app.js";
import { hashKey } from "./auth.js";

const ACME = "acme-key-0123456789abcdef";
const OTHER = "other-key-0123456789abcdef";
const ADMIN = "admin-key-0123456789abcdef";
let n = 0;
const fresh = (prefix = "acct") => `${prefix}-${Date.now().toString(36)}-${++n}`;

describe.skipIf(!dbTestsEnabled)("the HTTP API", () => {
  let db: postgres.Sql;
  let served: BillingApp;
  let logged: Array<Record<string, unknown>> = [];

  beforeAll(async () => {
    db = await connectLedgerTestDb();
    served = createApp({
      db,
      credentials: { keys: new Map([[hashKey(ACME), "acme"], [hashKey(OTHER), "other"]]), adminKeyHash: hashKey(ADMIN) },
      log: (e) => void logged.push(e),
    });
  }, 60_000);
  afterAll(async () => {
    served.close();
    await disconnectLedgerTestDb();
  });

  async function call(method: string, path: string, o: { key?: string | null; body?: unknown; raw?: string; app?: Hono } = {}) {
    const headers: Record<string, string> = {};
    const key = o.key === undefined ? ACME : o.key;
    if (key) headers.authorization = `Bearer ${key}`;
    if (o.body !== undefined || o.raw !== undefined) headers["content-type"] = "application/json";
    const res = await (o.app ?? served.app).request(`http://billing.test${path}`, {
      method,
      headers,
      body: o.raw ?? (o.body === undefined ? undefined : JSON.stringify(o.body)),
    });
    const text = await res.text();
    return { status: res.status, headers: res.headers, body: (text ? JSON.parse(text) : null) as any };
  }
  const open = async (plan = "personal", key: string = ACME) => {
    const account_id = fresh();
    const r = await call("POST", "/v1/accounts", { key, body: { account_id, plan } });
    expect(r.status).toBe(200);
    return account_id;
  };

  describe("who may call", () => {
    it("answers health checks to anyone, and readiness only when the database is there", async () => {
      expect((await call("GET", "/healthz", { key: null })).body).toEqual({ ok: true });
      expect(await call("GET", "/readyz", { key: null })).toMatchObject({ status: 200, body: { ok: true } });
    });

    it("refuses a call with no key, a wrong key and a key of the wrong kind, and says how to send one", async () => {
      for (const key of [null, "nope", ADMIN]) {
        const r = await call("GET", "/v1/whoami", { key });
        expect(r.status).toBe(401);
        expect(r.body.error.code).toBe("unauthorized");
        expect(r.headers.get("www-authenticate")).toContain("Bearer");
      }
      expect((await call("POST", "/v1/admin/jobs/renew", { key: ACME })).status).toBe(401);
      expect((await call("POST", "/v1/admin/jobs/renew", { key: null })).status).toBe(401);
    });

    it("tells a key which product it opens", async () => {
      expect((await call("GET", "/v1/whoami")).body).toEqual({ product: "acme" });
      expect((await call("GET", "/v1/whoami", { key: OTHER })).body).toEqual({ product: "other" });
    });

    it("keeps one product's accounts out of reach of another", async () => {
      const a = await open("studio");
      expect((await call("GET", `/v1/accounts/${a}/state`)).status).toBe(200);
      const r = await call("GET", `/v1/accounts/${a}/state`, { key: OTHER });
      expect(r).toMatchObject({ status: 404, body: { error: { code: "account_not_found" } } });
      // The same id in the other product is a different account.
      expect((await call("POST", "/v1/accounts", { key: OTHER, body: { account_id: a, plan: "personal" } })).status).toBe(200);
      expect((await call("GET", `/v1/accounts/${a}/state`, { key: OTHER })).body.tier_slug).toBe("personal");
      expect((await call("GET", `/v1/accounts/${a}/state`)).body.tier_slug).toBe("studio");
    });

    it("never writes a key into the log", async () => {
      await call("GET", "/v1/whoami");
      await call("GET", "/v1/whoami", { key: "wrong-key-0123456789abcdef" });
      const text = JSON.stringify(logged);
      for (const key of [ACME, OTHER, ADMIN, "wrong-key-0123456789abcdef"]) expect(text).not.toContain(key);
      expect(logged.some((e) => e.msg === "request" && e.path === "/v1/whoami" && e.status === 401)).toBe(true);
    });
  });

  describe("an account's life", () => {
    it("starts on its plan, spends, tops up, changes plan, and reads back what each did", async () => {
      const a = await open("personal");
      expect((await call("GET", `/v1/accounts/${a}/state`)).body).toEqual({
        tier_slug: "personal", monthly_grant_credits: 100, adjustments_credits: 0, effective_grant_credits: 100, used_credits: 0, pct_used: 0, state: "ok", source: "column",
        available_credits: 100,
      });

      expect((await call("POST", `/v1/accounts/${a}/authorize`, { body: { estimate_credits: 70 } })).body).toEqual({ allowed: true });
      const refused = await call("POST", `/v1/accounts/${a}/authorize`, { body: { estimate_credits: 101 } });
      expect(refused).toMatchObject({ status: 200, body: { allowed: false, reason: "insufficient_credits" } });
      expect(refused.body.message).toContain("Free trial wallet is exhausted");

      const usage = { kind: "run", idempotency_key: "run-1", credits: 30 };
      expect((await call("POST", `/v1/accounts/${a}/usage`, { body: usage })).body).toEqual({ ok: true });
      expect((await call("POST", `/v1/accounts/${a}/usage`, { body: usage })).status).toBe(200);
      expect((await call("GET", `/v1/accounts/${a}/state`)).body).toMatchObject({ used_credits: 30, pct_used: 30, available_credits: 70 });

      const topup = { credits: 500, reason: "topup", idempotency_key: "pay-1" };
      expect((await call("POST", `/v1/accounts/${a}/grants`, { body: topup })).body).toEqual({ ok: true });
      await call("POST", `/v1/accounts/${a}/grants`, { body: topup });
      expect((await call("GET", `/v1/accounts/${a}/state`)).body).toMatchObject({ adjustments_credits: 500, effective_grant_credits: 600, used_credits: 30, available_credits: 570 });

      expect((await call("PUT", `/v1/accounts/${a}/plan`, { body: { plan: "studio", new_cycle: true, idempotency_key: "buy-1" } })).body).toEqual({ applied: true });
      // What was bought carries into the new cycle: 1,000 of the plan and 500 bought, so 1,500 is available though the
      // cycle's grant is 1,000 and none of it is used.
      expect((await call("GET", `/v1/accounts/${a}/state`)).body).toMatchObject({
        tier_slug: "studio", monthly_grant_credits: 1000, used_credits: 0, available_credits: 1500,
      });
      expect((await call("POST", `/v1/accounts/${a}/authorize`, { body: { estimate_credits: 1500 } })).body).toEqual({ allowed: true });
      expect((await call("POST", `/v1/accounts/${a}/authorize`, { body: { estimate_credits: 1501 } })).body.allowed).toBe(false);

      const period = await call("GET", `/v1/accounts/${a}/period`);
      expect(new Date(period.body.period_start).getTime()).toBeLessThanOrEqual(Date.now());
      expect((await call("GET", `/v1/accounts/${a}/parity`)).body).toMatchObject({ drift: false, delta: 0 });
    });

    it("charges a key once, and refuses the same key for a different charge", async () => {
      const a = await open("studio");
      const send = (credits: number) => call("POST", `/v1/accounts/${a}/usage`, { body: { kind: "run", idempotency_key: "k", credits } });
      expect((await send(10)).status).toBe(200);
      expect((await send(10)).status).toBe(200);
      expect((await call("GET", `/v1/accounts/${a}/state`)).body.used_credits).toBe(10);
      expect(await send(11)).toMatchObject({ status: 409, body: { error: { code: "idempotency_conflict" } } });
    });

    it("says an unknown plan is unknown, and lists the plans there are", async () => {
      const a = await open();
      const r = await call("PUT", `/v1/accounts/${a}/plan`, { body: { plan: "platinum" } });
      expect(r).toMatchObject({ status: 404, body: { error: { code: "unknown_plan" } } });
      expect(r.body.error.message).toContain("studio");
    });

    it("says an account it has never heard of is unknown, on a read, a charge and a top-up alike", async () => {
      for (const [method, path, body] of [
        ["GET", "/v1/accounts/ghost/state", undefined],
        ["POST", "/v1/accounts/ghost/authorize", { estimate_credits: 1 }],
        ["POST", "/v1/accounts/ghost/usage", { kind: "run", idempotency_key: "g", credits: 1 }],
        ["POST", "/v1/accounts/ghost/grants", { credits: 5, reason: "promo", idempotency_key: "g" }],
        ["GET", "/v1/accounts/ghost/usage", undefined],
      ] as const) {
        expect(await call(method, path, { body }), `${method} ${path}`).toMatchObject({ status: 404, body: { error: { code: "account_not_found" } } });
      }
    });

    it("reports balance.exhausted in the log with the product it happened to", async () => {
      logged = [];
      const a = await open();
      await call("POST", `/v1/accounts/${a}/authorize`, { body: { estimate_credits: 5000 } });
      expect(logged).toContainEqual(expect.objectContaining({ msg: "billing event", type: "balance.exhausted", product: "acme", account_id: a }));
    });
  });

  describe("what a request must look like", () => {
    it("refuses a body that is not JSON", async () => {
      expect(await call("POST", "/v1/accounts", { raw: "{ nope" })).toMatchObject({ status: 400, body: { error: { code: "invalid_json" } } });
    });

    it("says which field is wrong", async () => {
      const r = await call("POST", "/v1/accounts", { body: { account_id: "", plan: 5 } });
      expect(r.status).toBe(400);
      expect(r.body.error.code).toBe("invalid_request");
      expect(r.body.error.details.map((d: { path: string }) => d.path).sort()).toEqual(["account_id", "plan"]);
    });

    it("wants credits or tokens to charge, not both and not neither, and a sku for a usage charge", async () => {
      const a = await open("studio");
      const base = { kind: "run", idempotency_key: "v" };
      const metered = { model_id: "m", input_tokens: 1, output_tokens: 1 };
      expect((await call("POST", `/v1/accounts/${a}/usage`, { body: base })).status).toBe(400);
      expect((await call("POST", `/v1/accounts/${a}/usage`, { body: { ...base, credits: 5, metered } })).status).toBe(400);
      expect((await call("POST", `/v1/accounts/${a}/usage`, { body: { kind: "usage", idempotency_key: "v", credits: 5 } })).status).toBe(400);
      expect((await call("POST", `/v1/accounts/${a}/usage`, { body: { ...base, credits: "5" } })).status).toBe(400);
    });

    it("refuses a body that is too large", async () => {
      const small = createApp({ db, credentials: { keys: new Map([[hashKey(ACME), "acme"]]), adminKeyHash: null }, maxBodyBytes: 1024, log: () => {} });
      const r = await call("POST", "/v1/accounts", { app: small.app, body: { account_id: "x".repeat(5000), plan: "personal" } });
      expect(r).toMatchObject({ status: 413, body: { error: { code: "payload_too_large" } } });
      small.close();
    });

    it("answers a route that does not exist in JSON", async () => {
      expect(await call("GET", "/v1/nope")).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
    });
  });

  describe("pricing and usage", () => {
    it("prices a call as the meter does, and publishes the book and the margin it prices with", async () => {
      const input = { model_id: "claude-sonnet-4-6", input_tokens: 1000, output_tokens: 500 };
      const r = await call("POST", "/v1/price", { body: input });
      expect(r.body).toEqual(JSON.parse(JSON.stringify(meterRun({ account_id: "", ...input }))));
      const book = (await call("GET", "/v1/prices")).body;
      expect(book.prices.length).toBeGreaterThan(5);
      expect(book.meter).toEqual({ usd_per_credit: 0.0001, margin_multiplier: 1.15 });
      expect(book.fallback.model_id).toBe("__fallback__");
    });

    it("lists the plans", async () => {
      const r = (await call("GET", "/v1/plans")).body;
      expect(r.fallback).toBe("personal");
      expect(r.plans.map((p: { slug: string }) => p.slug)).toContain("studio");
    });

    it("prices and charges the tokens of a call in one request, and keeps what it was as an event", async () => {
      const a = await open("studio");
      const input = { model_id: "claude-sonnet-4-6", input_tokens: 1000, output_tokens: 500 };
      const expected = meterRun({ account_id: a, ...input });
      const r = await call("POST", `/v1/accounts/${a}/usage`, { body: { kind: "run", idempotency_key: "m1", metered: { ...input, dimensions: { agent_id: "agent-7" } } } });
      expect(r).toMatchObject({ status: 200, body: { ok: true, credits: expected.cost_credits, priced: { price_source: "canonical", cost_credits: expected.cost_credits } } });
      expect((await call("GET", `/v1/accounts/${a}/state`)).body.used_credits).toBe(expected.cost_credits);

      const events = (await call("GET", `/v1/accounts/${a}/usage`)).body.events;
      expect(events).toHaveLength(1);
      expect(events[0]).toMatchObject({
        account_id: a, meter: "run", model: "claude-sonnet-4-6", credits: expected.cost_credits, price_source: "canonical",
        quantities: { input_tokens: 1000, output_tokens: 500 }, dimensions: { agent_id: "agent-7" },
      });
      expect(events[0].rate_card).toMatch(/^claude-sonnet-4-6@/);
      expect(events[0].margin_usd_micros).toBe(events[0].price_usd_micros - events[0].vendor_usd_micros);
    });

    it("adds usage up by model, with how much of it has an event", async () => {
      const a = await open("studio");
      for (const [i, model_id] of ["claude-sonnet-4-6", "claude-sonnet-4-6", "claude-opus-4-6"].entries()) {
        await call("POST", `/v1/accounts/${a}/usage`, { body: { kind: "run", idempotency_key: `r${i}`, metered: { model_id, input_tokens: 2000, output_tokens: 1000 } } });
      }
      await call("POST", `/v1/accounts/${a}/usage`, { body: { kind: "run", idempotency_key: "bare", credits: 7 } });
      const report = (await call("GET", `/v1/usage/report?account=${a}&group_by=model&limit=10`)).body;
      expect(report.rows.map((r: { key: string; events: number }) => [r.key, r.events]).sort()).toEqual([["claude-opus-4-6", 1], ["claude-sonnet-4-6", 2]]);
      expect(report.total.events).toBe(3);
      expect(report.coverage).toMatchObject({ charges: 4, described: 3, charged_credits: report.total.credits + 7 });
      // Another product sees none of it.
      expect((await call("GET", `/v1/usage/report?account=${a}`, { key: OTHER })).body.total.events).toBe(0);
    });

    it("refuses a report grouped by something it cannot group by", async () => {
      expect(await call("GET", "/v1/usage/report?group_by=colour")).toMatchObject({ status: 422, body: { error: { code: "invalid_input" } } });
    });
  });

  describe("limits on calls", () => {
    it("hands out a lease for a call in flight, holds the limit until it is given back, and does not let another product give it back", async () => {
      const a = await open("personal");
      const take = () => call("POST", `/v1/accounts/${a}/rate`, { body: { dimension: "concurrent_runs" } });
      const held = [];
      for (let i = 0; i < 3; i++) {
        const r = await take();
        expect(r.body).toMatchObject({ allowed: true, lease_id: expect.any(String) });
        held.push(r.body.lease_id as string);
      }
      expect(await take()).toMatchObject({ status: 200, body: { allowed: false, reason: "rate_limited" } });

      expect((await call("DELETE", `/v1/leases/${held[0]}`, { key: OTHER })).status).toBe(204);
      expect((await take()).body.allowed).toBe(false);

      expect((await call("DELETE", `/v1/leases/${held[0]}`)).status).toBe(204);
      expect((await take()).body.allowed).toBe(true);
      // Giving back what is already back, or never was, is the same answer.
      expect((await call("DELETE", `/v1/leases/${held[0]}`)).status).toBe(204);
      expect((await call("DELETE", "/v1/leases/not-a-lease")).status).toBe(204);
    });

    it("counts calls in a minute by their weight, and needs no lease for them", async () => {
      const a = await open("personal");
      const take = (weight: number) => call("POST", `/v1/accounts/${a}/rate`, { body: { dimension: "runs_per_minute", weight } });
      const first = await take(10);
      expect(first.body).toEqual({ allowed: true });
      expect((await take(1)).body).toMatchObject({ allowed: false, reason: "rate_limited" });
    });

    it("counts a report-only use apart, so it takes nothing from the calls that are limited", async () => {
      const a = await open("personal");
      const take = (report_only?: boolean) => call("POST", `/v1/accounts/${a}/rate`, { body: { dimension: "concurrent_runs", report_only } });
      for (let i = 0; i < 3; i++) expect((await take(true)).body.allowed).toBe(true);
      expect((await take(true)).body).toMatchObject({ allowed: false, reason: "rate_limited" });
      expect((await take()).body.allowed).toBe(true);
    });

    it("judges a plan's cap on the count it is sent, and refuses nothing on a count that is not a number", async () => {
      const a = await open("personal");
      const ask = (body: unknown) => call("POST", `/v1/accounts/${a}/quota`, { body });
      expect((await ask({ name: "max_agents", used: 4 })).body).toEqual({ allowed: true });
      expect(await ask({ name: "max_agents", used: 5 })).toMatchObject({ status: 200, body: { allowed: false, reason: "quota_reached", limit: 5 } });
      expect((await ask({ name: "max_agents", used: 5, adding: 0 })).body).toEqual({ allowed: true });
      expect((await ask({ name: "max_agents", used: null })).body).toEqual({ allowed: true });
      expect((await ask({ name: "max_agents" })).status).toBe(400);
      expect((await call("POST", `/v1/accounts/${a}/quota`, { key: null, body: { name: "max_agents", used: 1 } })).status).toBe(401);
    });

    it("judges an account it has not been told about on the fallback plan", async () => {
      const nobody = fresh("nobody");
      expect(await call("POST", `/v1/accounts/${nobody}/quota`, { body: { name: "max_agents", used: 5 } })).toMatchObject({ status: 200, body: { allowed: false, limit: 5 } });
      expect(await call("POST", `/v1/accounts/${nobody}/rate`, { body: { dimension: "runs_per_minute" } })).toMatchObject({ status: 200, body: { allowed: true } });
    });
  });

  describe("the admin routes", () => {
    it("brings an account over with its balance", async () => {
      const external_id = fresh("imported");
      const r = await call("POST", "/v1/admin/import", {
        key: ADMIN,
        body: { product: "acme", external_id, plan: "studio", plan_grant: 1000, cycle_start: new Date(Date.now() - 5 * 86_400_000).toISOString(), balance: 700, adjustments: 0, used: 300 },
      });
      expect(r.status).toBe(200);
      expect((await call("GET", `/v1/accounts/${external_id}/state`)).body).toMatchObject({ tier_slug: "studio", monthly_grant_credits: 1000, used_credits: 300 });
    });

    it("runs the two jobs for every product", async () => {
      const renew = await call("POST", "/v1/admin/jobs/renew", { key: ADMIN });
      expect(Object.keys(renew.body).sort()).toEqual(["acme", "other"]);
      expect(renew.body.acme).toMatchObject({ errored: 0 });
      const reconcile = await call("POST", "/v1/admin/jobs/reconcile", { key: ADMIN });
      expect(reconcile.body.acme).toMatchObject({ drifted: 0, errored: 0 });
    });
  });
});
