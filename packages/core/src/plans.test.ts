import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { CatalogError, DEFAULT_PLANS, createPlanCatalog, defaultPlanCatalog, isUnlimited, parsePlans, tierBySlug } from "./plans.js";

const example = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../../examples/${name}`, import.meta.url), "utf8"));

describe("the default catalog", () => {
  it("lists each plan once, cheapest first by the ladder the refusals use", () => {
    expect(DEFAULT_PLANS.map((p) => p.slug)).toEqual(["personal", "studio", "standard", "growth", "advance", "team", "business", "enterprise"]);
    expect(new Set(DEFAULT_PLANS.map((p) => p.slug)).size).toBe(DEFAULT_PLANS.length);
  });

  it("treats a missing or unknown plan as the one named as the fallback", () => {
    expect(defaultPlanCatalog.fallback.slug).toBe("personal");
    expect(defaultPlanCatalog.get(null)).toBeUndefined();
    expect(defaultPlanCatalog.get("nope")).toBeUndefined();
    expect(defaultPlanCatalog.get("studio")?.label).toBe("Studio");
  });

  it("names the next plan up only when it grants more credits", () => {
    expect(defaultPlanCatalog.nextUp(tierBySlug("personal")!)?.slug).toBe("studio");
    expect(defaultPlanCatalog.nextUp(tierBySlug("team")!)?.slug).toBe("business");
    // advance grants 1,990,000 and the plan after it, team, grants 10,000: no upgrade to name.
    expect(defaultPlanCatalog.nextUp(tierBySlug("advance")!)).toBeUndefined();
    expect(defaultPlanCatalog.nextUp(tierBySlug("enterprise")!)).toBeUndefined();
  });

  it("sets the five limits on every plan, and -1 means no limit", () => {
    for (const plan of DEFAULT_PLANS) {
      for (const k of ["runs_per_minute", "concurrent_runs", "tokens_per_minute", "vendor_usd_per_minute", "webhook_per_minute"] as const) {
        expect(typeof plan.rate_limits[k], `${plan.slug}.${k}`).toBe("number");
      }
    }
    expect(isUnlimited(-1)).toBe(true);
    expect(isUnlimited(0)).toBe(false);
    expect(tierBySlug("enterprise")!.rate_limits.runs_per_minute).toBe(-1);
  });
});

describe("createPlanCatalog", () => {
  const plans = parsePlans(example("plans.json"));

  it("uses the first free plan as the fallback unless told otherwise", () => {
    expect(createPlanCatalog(plans).fallback.slug).toBe("free");
    expect(createPlanCatalog(plans, { fallback: "pro" }).fallback.slug).toBe("pro");
  });

  it("refuses a fallback that is not in the catalog, an empty catalog and a repeated slug", () => {
    expect(() => createPlanCatalog(plans, { fallback: "gold" })).toThrow(CatalogError);
    expect(() => createPlanCatalog([])).toThrow(CatalogError);
    expect(() => createPlanCatalog([plans[0]!, plans[0]!])).toThrow(/share a slug/);
  });

  it("works with plans and dimensions of its own", () => {
    const catalog = createPlanCatalog(plans);
    expect(catalog.get("pro")?.rate_limits.requests_per_minute).toBe(300);
    expect(catalog.nextUp(catalog.get("free")!)?.slug).toBe("pro");
    // business grants more than pro, enterprise has no credit limit (-1) so it grants "less" and is never named.
    expect(catalog.nextUp(catalog.get("business")!)).toBeUndefined();
  });
});

describe("parsePlans", () => {
  it("accepts the example catalog and keeps it as written", () => {
    const parsed = parsePlans(example("plans.json"));
    expect(parsed.map((p) => p.slug)).toEqual(["free", "pro", "business", "enterprise"]);
    expect(parsed[3]).toMatchObject({ monthly_grant_credits: -1, self_serve: false, rate_limits: { requests_per_minute: -1 } });
  });

  it("needs only a slug, a label and a grant, and fills in the rest", () => {
    expect(parsePlans([{ slug: "solo", label: "Solo", monthly_grant_credits: 500 }])).toEqual([
      { slug: "solo", label: "Solo", monthly_price_usd: 0, monthly_grant_credits: 500, hard_caps: {}, rate_limits: {}, self_serve: true },
    ]);
  });

  it("passes display copy through", () => {
    const [p] = parsePlans([{ slug: "solo", label: "Solo", monthly_grant_credits: 500, tagline: "For one", features: ["a", "b"] }]);
    expect(p).toMatchObject({ tagline: "For one", features: ["a", "b"] });
  });

  it("lists every problem at once, with where each is", () => {
    let error: unknown;
    try {
      parsePlans([
        { slug: "Bad Slug", label: "", monthly_grant_credits: 1.5 },
        { slug: "ok", label: "Ok", monthly_grant_credits: 10, rate_limits: { per_minute: "ten" }, hard_caps: [] },
        "nope",
      ]);
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(CatalogError);
    const problems = (error as CatalogError).problems.join("\n");
    expect(problems).toContain("plans[0].slug");
    expect(problems).toContain("plans[0].label");
    expect(problems).toContain("plans[0].monthly_grant_credits");
    expect(problems).toContain("plans[1].rate_limits.per_minute");
    expect(problems).toContain("plans[1].hard_caps");
    expect(problems).toContain("plans[2]: expected an object");
  });

  it("refuses a repeated slug, a negative grant other than -1, and a list that is not a list", () => {
    expect(() => parsePlans([{ slug: "a", label: "A", monthly_grant_credits: 1 }, { slug: "a", label: "A2", monthly_grant_credits: 2 }])).toThrow(/listed twice/);
    expect(() => parsePlans([{ slug: "a", label: "A", monthly_grant_credits: -5 }])).toThrow(/monthly_grant_credits/);
    expect(() => parsePlans({})).toThrow(CatalogError);
    expect(() => parsePlans([])).toThrow(CatalogError);
  });
});
