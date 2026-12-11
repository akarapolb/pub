import { afterEach, describe, expect, it, vi } from "vitest";
import { METER_CONSTANTS, meterRun, resetModelPriceCatalog } from "@pub/core";
import { BillingApiError, BillingUnavailableError, createBillingClient, type BillingClientOptions } from "./index.js";

interface Call {
  method: string;
  url: string;
  headers: Record<string, string>;
  body: any;
}
type Reply = Response | Error | Promise<Response> | (() => Response | Promise<Response>);

const reply = (status: number, body?: unknown) => new Response(body === undefined ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
const apiError = (status: number, code: string, message = code) => reply(status, { error: { code, message } });

/** A fetch that answers from a list, in order, and remembers what it was asked. The last answer is repeated. */
function fakeFetch(...replies: Reply[]) {
  const calls: Call[] = [];
  const impl = async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    calls.push({ method: init?.method ?? "GET", url: String(url), headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(init.body as string) : undefined });
    const next = replies[Math.min(calls.length - 1, replies.length - 1)]!;
    if (next instanceof Error) throw next;
    if (typeof next === "function") return next();
    // A body can be read once, and an answer that is repeated is read each time.
    return (await next).clone();
  };
  return { fetch: impl as typeof fetch, calls };
}

const client = (f: ReturnType<typeof fakeFetch>, o: Partial<BillingClientOptions> = {}) =>
  createBillingClient({ baseUrl: "https://billing.test/", apiKey: "key-123", fetch: f.fetch, retries: 2, ...o });

afterEach(() => {
  resetModelPriceCatalog();
  vi.restoreAllMocks();
});

describe("a request", () => {
  it("carries the key, goes to the account's path and keeps a slash in an id from changing it", async () => {
    const f = fakeFetch(reply(200, { tier_slug: "free" }));
    await client(f).state({ account_id: "org/42 a" });
    expect(f.calls[0]).toMatchObject({ method: "GET", url: "https://billing.test/v1/accounts/org%2F42%20a/state" });
    expect(f.calls[0]!.headers.authorization).toBe("Bearer key-123");
  });

  it("reads a date as a date", async () => {
    const f = fakeFetch(reply(200, { period_start: "2026-03-01T00:00:00.000Z" }));
    expect((await client(f).periodStart({ account_id: "a" })).getTime()).toBe(Date.parse("2026-03-01T00:00:00Z"));
  });
});

describe("when the service fails", () => {
  it("sends a safe call again after a 5xx and after a network error, and returns the answer it finally gets", async () => {
    const f = fakeFetch(apiError(503, "unavailable"), new Error("socket hang up"), reply(200, { allowed: true }));
    expect(await client(f).authorize({ account_id: "a", estimate_credits: 5 })).toEqual({ allowed: true });
    expect(f.calls).toHaveLength(3);
  });

  it("does not send a call again that the service understood and refused", async () => {
    const f = fakeFetch(apiError(404, "account_not_found", "no such account"));
    const e = await client(f).state({ account_id: "a" }).catch((x) => x);
    expect(e).toBeInstanceOf(BillingApiError);
    expect(e).toMatchObject({ status: 404, code: "account_not_found", message: "no such account" });
    expect(f.calls).toHaveLength(1);
  });

  it("gives up after its tries and says the service could not be reached", async () => {
    const f = fakeFetch(new Error("connect ECONNREFUSED"));
    const e = await client(f, { retries: 1 }).state({ account_id: "a" }).catch((x) => x);
    expect(e).toBeInstanceOf(BillingUnavailableError);
    expect(f.calls).toHaveLength(2);
  });

  it("gives up on a request that takes longer than its time", async () => {
    const never: typeof fetch = (_url, init) => new Promise((_, reject) => init!.signal!.addEventListener("abort", () => reject(new Error("aborted"))));
    const e = await createBillingClient({ baseUrl: "https://b.test", apiKey: "k", fetch: never, timeoutMs: 20, retries: 0 }).state({ account_id: "a" }).catch((x) => x);
    expect(e).toBeInstanceOf(BillingUnavailableError);
  });

  it("lets authorize, acquireRate and quota through when the service is down and it was told to, and not when it was not", async () => {
    const down = () => fakeFetch(apiError(500, "internal"));
    expect(await client(down(), { failOpen: true, retries: 0 }).authorize({ account_id: "a", estimate_credits: 1 })).toEqual({ allowed: true });
    expect(await client(down(), { failOpen: true, retries: 0 }).acquireRate({ account_id: "a", dimension: "concurrent_runs" })).toMatchObject({ allowed: true });
    expect(await client(down(), { failOpen: true, retries: 0 }).quota({ account_id: "a", name: "max_agents", used: 9 })).toEqual({ allowed: true });
    await expect(client(down(), { retries: 0 }).authorize({ account_id: "a", estimate_credits: 1 })).rejects.toBeInstanceOf(BillingApiError);
    await expect(client(down(), { retries: 0 }).quota({ account_id: "a", name: "max_agents", used: 9 })).rejects.toBeInstanceOf(BillingApiError);
    // A refusal is an answer, not an outage: failing open does not skip it.
    await expect(client(fakeFetch(apiError(404, "account_not_found")), { failOpen: true }).authorize({ account_id: "a", estimate_credits: 1 })).rejects.toBeInstanceOf(BillingApiError);
  });
});

describe("recordUsage", () => {
  it("never rejects: it tries again under the same key, then tells onUsageError", async () => {
    const onUsageError = vi.fn();
    const f = fakeFetch(apiError(500, "internal"));
    await expect(client(f, { onUsageError }).recordUsage({ kind: "run", account_id: "a", idempotency_key: "", credits: 5 })).resolves.toBeUndefined();
    expect(f.calls).toHaveLength(3);
    expect(new Set(f.calls.map((c) => c.body.idempotency_key)).size).toBe(1);
    expect(f.calls[0]!.body.idempotency_key).toMatch(/^[0-9a-f-]{36}$/);
    expect(onUsageError).toHaveBeenCalledTimes(1);
    expect(onUsageError.mock.calls[0]![1]).toMatchObject({ kind: "run", account_id: "a" });
  });

  it("warns on the console when nobody is listening, and survives a listener that throws", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await client(fakeFetch(apiError(404, "account_not_found"))).recordUsage({ kind: "run", account_id: "a", idempotency_key: "k", credits: 5 });
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("recordUsage(run) failed"), expect.any(String));
    await expect(
      client(fakeFetch(apiError(404, "x")), { onUsageError: () => { throw new Error("handler broke"); } }).recordUsage({ kind: "usage", account_id: "a", idempotency_key: "k", credits: 5, meter_sku: "s" }),
    ).resolves.toBeUndefined();
  });

  it("sends nothing for an amount that is not a number", async () => {
    const f = fakeFetch(reply(200, { ok: true }));
    for (const credits of [NaN, Infinity, -Infinity]) await client(f).recordUsage({ kind: "run", account_id: "a", idempotency_key: "k", credits });
    expect(f.calls).toHaveLength(0);
  });

  it("sends a usage charge with its sku, cost and description", async () => {
    const f = fakeFetch(reply(200, { ok: true }));
    const detail = { model: "m", meter: { vendor_usd: 0.1, cost_usd: 0.2, price_source: "canonical" as const, rate_card: "m@2026-01-01" } };
    await client(f).recordUsage({ kind: "usage", account_id: "a", idempotency_key: "k", credits: 7, cost_usd: 0.0007, meter_sku: "kb_search", ref: { q: 1 }, detail });
    expect(f.calls[0]).toMatchObject({ method: "POST", url: "https://billing.test/v1/accounts/a/usage", body: { kind: "usage", idempotency_key: "k", credits: 7, cost_usd: 0.0007, meter_sku: "kb_search", ref: { q: 1 }, detail } });
  });
});

describe("what JSON cannot carry", () => {
  it("sends NaN as null and infinity as the largest number, which is what the port reads them as", async () => {
    const f = fakeFetch(reply(200, { allowed: true }));
    await client(f).authorize({ account_id: "a", estimate_credits: NaN });
    await client(f).authorize({ account_id: "a", estimate_credits: Infinity });
    await client(f).authorize({ account_id: "a", estimate_credits: -Infinity });
    expect(f.calls.map((c) => c.body.estimate_credits)).toEqual([null, Number.MAX_VALUE, -Number.MAX_VALUE]);
  });
});

describe("grant and applyPlan", () => {
  it("makes a grant fail loudly, so a payment is retried and not lost", async () => {
    await expect(client(fakeFetch(apiError(404, "account_not_found"))).grant({ account_id: "a", credits: 5, reason: "topup", idempotency_key: "p" })).rejects.toMatchObject({ code: "account_not_found" });
  });

  it("makes up a key when there is none, and sends the same one on a retry", async () => {
    const f = fakeFetch(apiError(503, "unavailable"), reply(200, { applied: true }));
    expect(await client(f).applyPlan({ account_id: "a", plan: "pro", new_cycle: true })).toBe(true);
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]!.body.idempotency_key).toBe(f.calls[1]!.body.idempotency_key);
    expect(f.calls[0]).toMatchObject({ method: "PUT", body: { plan: "pro", new_cycle: true } });
  });

  it("answers false for a plan the service does not know", async () => {
    expect(await client(fakeFetch(apiError(404, "unknown_plan"))).applyPlan({ account_id: "a", plan: "gold" })).toBe(false);
    await expect(client(fakeFetch(apiError(404, "account_not_found"))).applyPlan({ account_id: "a", plan: "pro" })).rejects.toBeInstanceOf(BillingApiError);
  });
});

describe("limits on calls in flight", () => {
  it("gives the slot back with a call to the lease, once, however often release is called", async () => {
    const f = fakeFetch(reply(200, { allowed: true, lease_id: "L1" }), reply(204));
    const r = await client(f).acquireRate({ account_id: "a", dimension: "concurrent_runs" });
    if (!r.allowed) throw new Error("expected a slot");
    r.release();
    r.release();
    await vi.waitFor(() => expect(f.calls).toHaveLength(2));
    expect(f.calls[1]).toMatchObject({ method: "DELETE", url: "https://billing.test/v1/leases/L1" });
  });

  it("waits for slots being given back before it asks for one, so the answer counts them as free", async () => {
    let finishRelease!: () => void;
    const slow = new Promise<Response>((resolve) => (finishRelease = () => resolve(reply(204))));
    const f = fakeFetch(reply(200, { allowed: true, lease_id: "L1" }), () => slow, reply(200, { allowed: true, lease_id: "L2" }));
    const c = client(f);
    const first = await c.acquireRate({ account_id: "a", dimension: "concurrent_runs" });
    if (!first.allowed) throw new Error("expected a slot");
    first.release();
    const second = c.acquireRate({ account_id: "a", dimension: "concurrent_runs" });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(f.calls).toHaveLength(2); // the second ask has not gone out
    finishRelease();
    expect(await second).toMatchObject({ allowed: true });
    expect(f.calls.map((x) => x.method)).toEqual(["POST", "DELETE", "POST"]);
  });

  it("reports a refusal as the port does, and needs no release for a window of calls", async () => {
    expect(await client(fakeFetch(reply(200, { allowed: false, reason: "rate_limited", message: "slow down" }))).acquireRate({ account_id: "a", dimension: "runs_per_minute" })).toEqual({
      allowed: false, reason: "rate_limited", message: "slow down",
    });
    const f = fakeFetch(reply(200, { allowed: true }));
    const r = await client(f).acquireRate({ account_id: "a", dimension: "runs_per_minute", weight: 3 });
    if (!r.allowed) throw new Error("expected a slot");
    r.release();
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.body).toEqual({ dimension: "runs_per_minute", weight: 3 });
  });

  it("passes report_only on, and sends a quota question with what the caller counted", async () => {
    const f = fakeFetch(reply(200, { allowed: true }));
    const c = client(f);
    await c.acquireRate({ account_id: "a", dimension: "runs_per_minute", report_only: true });
    await c.quota({ account_id: "a b", name: "max_agents", used: 4, adding: 2 });
    await c.quota({ account_id: "a", name: "max_agents", used: Number.NaN });
    expect(f.calls[0]!.body).toEqual({ dimension: "runs_per_minute", report_only: true });
    expect(f.calls[1]!.url).toBe("https://billing.test/v1/accounts/a%20b/quota");
    expect(f.calls[1]!.body).toEqual({ name: "max_agents", used: 4, adding: 2 });
    expect(f.calls[2]!.body).toEqual({ name: "max_agents", used: null });
  });

  it("does not send a request for a slot twice: a repeat could take two", async () => {
    const f = fakeFetch(apiError(503, "unavailable"));
    await expect(client(f).acquireRate({ account_id: "a", dimension: "concurrent_runs" })).rejects.toBeInstanceOf(BillingApiError);
    expect(f.calls).toHaveLength(1);
  });
});

describe("pricing", () => {
  const input = { account_id: "a", model_id: "claude-sonnet-4-6", input_tokens: 1000, output_tokens: 500 };

  it("prices at once and without a request", () => {
    const f = fakeFetch(reply(200, {}));
    expect(client(f).price(input)).toEqual(meterRun(input));
    expect(f.calls).toHaveLength(0);
  });

  it("prices as the service does once it has read the service's book and margin", async () => {
    const f = fakeFetch(reply(200, {
      prices: [{ model_id: "tiny", vendor: "acme", family: "acme", label: "Tiny", input_cost_per_m_usd: 1, output_cost_per_m_usd: 2, cache_read_cost_per_m_usd: 0, cache_write_cost_per_m_usd: 0, effective_at: "2026-01-01", superseded_at: null }],
      meter: { usd_per_credit: 0.001, margin_multiplier: 2 },
    }));
    const c = client(f);
    expect(await c.syncPrices()).toEqual({ models: 1 });
    const r = c.price({ account_id: "a", model_id: "tiny", input_tokens: 1_000_000, output_tokens: 1_000_000 });
    // $3 of vendor cost, doubled, at $0.001 a credit.
    expect(r).toMatchObject({ vendor_usd: 3, cost_usd: 6, cost_credits: 6000, price_source: "canonical" });
    expect(METER_CONSTANTS.MARGIN_MULTIPLIER).toBe(1.15); // the process's own numbers are untouched
    expect(meterRun({ ...input, model_id: "unknown" }).price_source).toBe("fallback");
  });

  it("sends the tokens of a call to be priced and charged by the service", async () => {
    const f = fakeFetch(reply(200, { ok: true, credits: 121, priced: { cost_credits: 121 } }));
    const r = await client(f).recordMetered({ account_id: "a", idempotency_key: "k", model_id: "m", input_tokens: 10, output_tokens: 5, at: new Date("2026-02-03T04:05:06Z"), dimensions: { agent_id: "x" } });
    expect(r.credits).toBe(121);
    expect(f.calls[0]).toMatchObject({
      url: "https://billing.test/v1/accounts/a/usage",
      body: { kind: "run", idempotency_key: "k", metered: { model_id: "m", input_tokens: 10, output_tokens: 5, at: "2026-02-03T04:05:06.000Z", dimensions: { agent_id: "x" } } },
    });
  });
});

describe("reads", () => {
  it("builds the query of a usage report, and of a list of events", async () => {
    const f = fakeFetch(reply(200, { events: [] }), reply(200, { rows: [] }));
    const c = client(f);
    await c.usageEvents("a", { limit: 5, before: new Date("2026-02-03T00:00:00Z") });
    await c.usageReport({ account: "a", group_by: "model", quantities: ["input_tokens", "output_tokens"], since: new Date("2026-01-01T00:00:00Z"), limit: 10 });
    expect(f.calls[0]!.url).toBe("https://billing.test/v1/accounts/a/usage?limit=5&before=2026-02-03T00%3A00%3A00.000Z");
    expect(new URL(f.calls[1]!.url).searchParams.get("quantities")).toBe("input_tokens,output_tokens");
    expect(new URL(f.calls[1]!.url).searchParams.get("since")).toBe("2026-01-01T00:00:00.000Z");
  });

  it("says whether the service is ready without ever throwing", async () => {
    expect(await client(fakeFetch(reply(200, { ok: true }))).ready()).toBe(true);
    expect(await client(fakeFetch(reply(503, { ok: false }))).ready()).toBe(false);
    expect(await client(fakeFetch(new Error("down"))).ready()).toBe(false);
  });

  it("refuses to be made without a fetch to use", () => {
    const real = globalThis.fetch;
    // @ts-expect-error a runtime with no fetch
    globalThis.fetch = undefined;
    try {
      expect(() => createBillingClient({ baseUrl: "https://b.test", apiKey: "k" })).toThrow(/no global fetch/);
    } finally {
      globalThis.fetch = real;
    }
  });
});
