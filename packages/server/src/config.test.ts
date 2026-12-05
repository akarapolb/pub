import { describe, expect, it } from "vitest";
import { hashKey } from "./auth.js";
import { ConfigError, loadConfig } from "./config.js";

const KEY = "acme-key-0123456789abcdef";
const ADMIN = "admin-key-0123456789abcdef";
const valid = { BILLING_DATABASE_URL: "postgres://u:p@localhost:5432/ledger", BILLING_API_KEYS: `acme=${KEY}` };

const files: Record<string, string> = {
  "plans.json": JSON.stringify([
    { slug: "free", label: "Free", monthly_grant_credits: 10 },
    { slug: "pro", label: "Pro", monthly_price_usd: 9, monthly_grant_credits: 1000 },
  ]),
  "prices.json": JSON.stringify([{ model_id: "m", input_cost_per_m_usd: 1, output_cost_per_m_usd: 2, effective_at: "2026-01-01" }]),
  "broken.json": "{ not json",
  "bad-plans.json": JSON.stringify([{ slug: "Bad Slug", label: "" }]),
};
const readFile = (path: string): string => {
  const text = files[path];
  if (text === undefined) throw new Error(`ENOENT: no such file, open '${path}'`);
  return text;
};
const load = (env: Record<string, string>) => loadConfig(env, readFile);
const problemsOf = (env: Record<string, string>): string[] => {
  try {
    load(env);
  } catch (e) {
    if (e instanceof ConfigError) return e.problems;
    throw e;
  }
  throw new Error("expected the configuration to be refused");
};

describe("loadConfig", () => {
  it("takes the minimum and fills in the rest", () => {
    const c = load(valid);
    expect(c).toMatchObject({ host: "0.0.0.0", port: 8080, dbPoolMax: 10, autoMigrate: true, prices: null, adminKeyHash: null });
    expect(c.leaseTtlMs).toBe(1_800_000);
    expect(c.renewIntervalMs).toBe(900_000);
    expect(c.reconcileIntervalMs).toBe(86_400_000);
    expect(c.plans.fallback.slug).toBe("personal");
  });

  it("keeps each key as its hash, and the product it opens", () => {
    const c = load({ ...valid, BILLING_API_KEYS: `acme=${KEY}, acme=${KEY}-rotated ,other=other-key-0123456789abcdef` });
    expect(c.keys.get(hashKey(KEY))).toBe("acme");
    expect(c.keys.get(hashKey(`${KEY}-rotated`))).toBe("acme");
    expect(c.keys.get(hashKey("other-key-0123456789abcdef"))).toBe("other");
    expect([...c.keys.keys()].some((k) => k.includes("acme-key"))).toBe(false);
  });

  it("lists every problem at once", () => {
    const problems = problemsOf({ BILLING_PORT: "abc", BILLING_AUTO_MIGRATE: "maybe" });
    expect(problems.map((p) => p.split(":")[0])).toEqual(expect.arrayContaining(["BILLING_DATABASE_URL", "BILLING_API_KEYS", "BILLING_PORT", "BILLING_AUTO_MIGRATE"]));
  });

  it("refuses a database URL that is not a postgres one", () => {
    expect(problemsOf({ ...valid, BILLING_DATABASE_URL: "mysql://x/y" })[0]).toContain("postgres://");
    expect(problemsOf({ ...valid, BILLING_DATABASE_URL: "not a url" })[0]).toContain("not a URL");
  });

  describe("keys", () => {
    it("refuses a short key and a placeholder, and says which entry without repeating the key", () => {
      const problems = problemsOf({ ...valid, BILLING_API_KEYS: "a=short,b=change-me-0123456789abcdef" });
      expect(problems).toHaveLength(2);
      expect(problems.join()).not.toContain("short,");
      expect(problems.join()).not.toContain("change-me-0123");
      expect(problems[0]).toContain("entry 1 (a)");
    });

    it("allows them when told it is development", () => {
      expect(load({ ...valid, BILLING_API_KEYS: "a=short", BILLING_ALLOW_INSECURE_KEYS: "1" }).keys.size).toBe(1);
    });

    it("refuses an entry that is not product=key, a product name that is not a name, and a key listed twice", () => {
      expect(problemsOf({ ...valid, BILLING_API_KEYS: "nokey" })[0]).toContain("expected product=key");
      expect(problemsOf({ ...valid, BILLING_API_KEYS: `Acme Inc=${KEY}` })[0]).toContain("product name");
      expect(problemsOf({ ...valid, BILLING_API_KEYS: `a=${KEY},b=${KEY}` })[0]).toContain("listed twice");
    });

    it("takes an admin key that is strong and its own", () => {
      expect(load({ ...valid, BILLING_ADMIN_KEY: ADMIN }).adminKeyHash).toBe(hashKey(ADMIN));
      expect(problemsOf({ ...valid, BILLING_ADMIN_KEY: "short" })[0]).toContain("BILLING_ADMIN_KEY");
      expect(problemsOf({ ...valid, BILLING_ADMIN_KEY: KEY })[0]).toContain("must not also be a product key");
    });
  });

  describe("numbers and switches", () => {
    it("reads them, and refuses what is out of range", () => {
      const c = load({ ...valid, BILLING_PORT: "9000", BILLING_RENEW_INTERVAL_SECONDS: "0", BILLING_AUTO_MIGRATE: "false", BILLING_LEASE_TTL_SECONDS: "60" });
      expect(c).toMatchObject({ port: 9000, renewIntervalMs: 0, autoMigrate: false, leaseTtlMs: 60_000 });
      expect(problemsOf({ ...valid, BILLING_PORT: "70000" })[0]).toContain("from 1 to 65535");
      expect(problemsOf({ ...valid, BILLING_DB_POOL_MAX: "1.5" })[0]).toContain("BILLING_DB_POOL_MAX");
    });
  });

  describe("plans and prices from files", () => {
    it("loads a plan catalog, and the first free plan is its fallback", () => {
      const c = load({ ...valid, BILLING_PLANS_FILE: "plans.json" });
      expect(c.plans.plans.map((p) => p.slug)).toEqual(["free", "pro"]);
      expect(c.plans.fallback.slug).toBe("free");
      expect(load({ ...valid, BILLING_PLANS_FILE: "plans.json", BILLING_FALLBACK_PLAN: "pro" }).plans.fallback.slug).toBe("pro");
    });

    it("loads a price book", () => {
      expect(load({ ...valid, BILLING_PRICES_FILE: "prices.json" }).prices?.map((p) => p.model_id)).toEqual(["m"]);
    });

    it("names the file when it cannot be read, is not JSON, or holds a bad catalog", () => {
      expect(problemsOf({ ...valid, BILLING_PLANS_FILE: "missing.json" })[0]).toMatch(/BILLING_PLANS_FILE \(missing\.json\): ENOENT/);
      expect(problemsOf({ ...valid, BILLING_PLANS_FILE: "broken.json" })[0]).toContain("not valid JSON");
      expect(problemsOf({ ...valid, BILLING_PLANS_FILE: "bad-plans.json" })[0]).toContain("plans[0].slug");
    });

    it("refuses a fallback plan that is not in the catalog, and one with no catalog to name it in", () => {
      expect(problemsOf({ ...valid, BILLING_PLANS_FILE: "plans.json", BILLING_FALLBACK_PLAN: "gold" })[0]).toContain("BILLING_FALLBACK_PLAN");
      expect(problemsOf({ ...valid, BILLING_FALLBACK_PLAN: "pro" })[0]).toContain("only meaningful with BILLING_PLANS_FILE");
    });
  });
});
