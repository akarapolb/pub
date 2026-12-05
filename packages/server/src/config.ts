import { readFileSync } from "node:fs";
import { createPlanCatalog, defaultPlanCatalog, parseModelPrices, parsePlans, type ModelPrice, type PlanCatalog } from "@pub/core";
import { hashKey } from "./auth.js";

/** Everything wrong with the settings, in one error, so they are fixed in one go. No message repeats a key. */
export class ConfigError extends Error {
  constructor(readonly problems: string[]) {
    super(`invalid configuration:\n - ${problems.join("\n - ")}`);
    this.name = "ConfigError";
  }
}

export interface Config {
  host: string;
  port: number;
  databaseUrl: string;
  dbPoolMax: number;
  /** Bring the ledger's schema up to date at start. */
  autoMigrate: boolean;
  /** SHA-256 of each API key to the product it opens. */
  keys: Map<string, string>;
  adminKeyHash: string | null;
  plans: PlanCatalog;
  /** The price book to load, or null for the one that ships with the code. */
  prices: ModelPrice[] | null;
  leaseTtlMs: number;
  /** 0 turns the job off. */
  renewIntervalMs: number;
  reconcileIntervalMs: number;
  maxBodyBytes: number;
}

type Env = Record<string, string | undefined>;

const PRODUCT = /^[a-z0-9][a-z0-9_-]{0,63}$/;
const MIN_KEY = 16;

export function loadConfig(env: Env = process.env, readFile: (path: string) => string = (p) => readFileSync(p, "utf8")): Config {
  const problems: string[] = [];
  const text = (name: string): string | undefined => {
    const v = env[name]?.trim();
    return v ? v : undefined;
  };
  const int = (name: string, fallback: number, min: number, max: number): number => {
    const raw = text(name);
    if (raw === undefined) return fallback;
    const n = Number(raw);
    if (!Number.isInteger(n) || n < min || n > max) {
      problems.push(`${name}: a whole number from ${min} to ${max}, got "${raw}"`);
      return fallback;
    }
    return n;
  };
  const flag = (name: string, fallback: boolean): boolean => {
    const raw = text(name)?.toLowerCase();
    if (raw === undefined) return fallback;
    if (["1", "true", "yes", "on"].includes(raw)) return true;
    if (["0", "false", "no", "off"].includes(raw)) return false;
    problems.push(`${name}: true or false, got "${raw}"`);
    return fallback;
  };

  const databaseUrl = text("BILLING_DATABASE_URL") ?? "";
  if (!databaseUrl) problems.push("BILLING_DATABASE_URL: required, a postgres:// URL");
  else {
    try {
      const protocol = new URL(databaseUrl).protocol;
      if (protocol !== "postgres:" && protocol !== "postgresql:") problems.push("BILLING_DATABASE_URL: must start with postgres:// or postgresql://");
    } catch {
      problems.push("BILLING_DATABASE_URL: not a URL");
    }
  }

  const insecure = flag("BILLING_ALLOW_INSECURE_KEYS", false);
  const weak = (key: string) => !insecure && (key.length < MIN_KEY || key.toLowerCase().startsWith("change-me"));
  const weakMessage = `at least ${MIN_KEY} characters and not a placeholder (BILLING_ALLOW_INSECURE_KEYS=1 allows short keys in development)`;

  const keys = new Map<string, string>();
  const rawKeys = text("BILLING_API_KEYS");
  if (!rawKeys) problems.push("BILLING_API_KEYS: required, product=key pairs separated by commas");
  else {
    rawKeys
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .forEach((pair, i) => {
        const at = pair.indexOf("=");
        const product = at > 0 ? pair.slice(0, at).trim() : "";
        const key = at > 0 ? pair.slice(at + 1).trim() : "";
        if (!product || !key) return void problems.push(`BILLING_API_KEYS entry ${i + 1}: expected product=key`);
        if (!PRODUCT.test(product)) return void problems.push(`BILLING_API_KEYS entry ${i + 1}: the product name is lowercase letters, digits, "_" or "-", up to 64 characters`);
        if (weak(key)) return void problems.push(`BILLING_API_KEYS entry ${i + 1} (${product}): the key must be ${weakMessage}`);
        const hash = hashKey(key);
        if (keys.has(hash)) return void problems.push(`BILLING_API_KEYS entry ${i + 1} (${product}): the same key is listed twice`);
        keys.set(hash, product);
      });
    if (keys.size === 0 && problems.every((p) => !p.startsWith("BILLING_API_KEYS"))) problems.push("BILLING_API_KEYS: no keys listed");
  }

  let adminKeyHash: string | null = null;
  const adminKey = text("BILLING_ADMIN_KEY");
  if (adminKey !== undefined) {
    if (weak(adminKey)) problems.push(`BILLING_ADMIN_KEY: must be ${weakMessage}`);
    else if (keys.has(hashKey(adminKey))) problems.push("BILLING_ADMIN_KEY: must not also be a product key");
    else adminKeyHash = hashKey(adminKey);
  }

  const fromFile = <T>(name: string, parse: (json: unknown) => T): T | null => {
    const path = text(name);
    if (path === undefined) return null;
    try {
      return parse(JSON.parse(readFile(path)));
    } catch (e) {
      const why = e instanceof SyntaxError ? "not valid JSON" : (e as Error).message;
      problems.push(`${name} (${path}): ${why}`);
      return null;
    }
  };

  const fallbackPlan = text("BILLING_FALLBACK_PLAN");
  const parsedPlans = fromFile("BILLING_PLANS_FILE", parsePlans);
  let plans = defaultPlanCatalog;
  if (parsedPlans) {
    try {
      plans = createPlanCatalog(parsedPlans, fallbackPlan === undefined ? {} : { fallback: fallbackPlan });
    } catch (e) {
      problems.push(`BILLING_FALLBACK_PLAN: ${(e as Error).message}`);
    }
  } else if (fallbackPlan !== undefined && text("BILLING_PLANS_FILE") === undefined) {
    problems.push("BILLING_FALLBACK_PLAN: only meaningful with BILLING_PLANS_FILE");
  }
  const prices = fromFile("BILLING_PRICES_FILE", parseModelPrices);

  const config: Config = {
    host: text("BILLING_HOST") ?? "0.0.0.0",
    port: int("BILLING_PORT", 8080, 1, 65535),
    databaseUrl,
    dbPoolMax: int("BILLING_DB_POOL_MAX", 10, 1, 200),
    autoMigrate: flag("BILLING_AUTO_MIGRATE", true),
    keys,
    adminKeyHash,
    plans,
    prices,
    leaseTtlMs: int("BILLING_LEASE_TTL_SECONDS", 1800, 1, 86_400) * 1000,
    renewIntervalMs: int("BILLING_RENEW_INTERVAL_SECONDS", 900, 0, 7 * 86_400) * 1000,
    reconcileIntervalMs: int("BILLING_RECONCILE_INTERVAL_SECONDS", 86_400, 0, 30 * 86_400) * 1000,
    maxBodyBytes: int("BILLING_MAX_BODY_BYTES", 1_048_576, 1024, 16 * 1_048_576),
  };
  if (problems.length > 0) throw new ConfigError(problems);
  return config;
}
