/** openapi.yaml says what the server does: every route is in it, and everything in it is a route. */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { parse } from "yaml";
import { createApp } from "./app.js";
import { hashKey } from "./auth.js";

const spec = parse(readFileSync(new URL("../../../openapi.yaml", import.meta.url), "utf8")) as {
  openapi: string;
  paths: Record<string, Record<string, { security?: unknown[]; responses?: Record<string, unknown> }>>;
  components: { schemas: Record<string, unknown>; responses: Record<string, unknown> };
};

/** `{id}` and `:id` are the same thing: where a value goes. */
const shape = (path: string) => path.replace(/\{[^}]+\}/g, "{}").replace(/:[A-Za-z_]+/g, "{}");
const METHODS = ["get", "post", "put", "delete", "patch"];

describe("openapi.yaml", () => {
  // The routes never touch the database until they are called, so a stand-in is enough to list them.
  const { app } = createApp({ db: {} as never, credentials: { keys: new Map([[hashKey("k".repeat(20)), "p"]]), adminKeyHash: null }, log: () => {} });
  const served = new Set(app.routes.filter((r) => r.method !== "ALL").map((r) => `${r.method.toLowerCase()} ${shape(r.path)}`));
  const documented = new Set(Object.entries(spec.paths).flatMap(([path, ops]) => Object.keys(ops).filter((m) => METHODS.includes(m)).map((m) => `${m} ${shape(path)}`)));

  it("is OpenAPI 3.1", () => {
    expect(spec.openapi).toMatch(/^3\.1\./);
  });

  it("documents every route the server has", () => {
    expect([...served].filter((r) => !documented.has(r)).sort()).toEqual([]);
  });

  it("documents no route the server does not have", () => {
    expect([...documented].filter((r) => !served.has(r)).sort()).toEqual([]);
  });

  it("says who may call each route, and every route says what it answers", () => {
    for (const [path, ops] of Object.entries(spec.paths)) {
      for (const [method, op] of Object.entries(ops)) {
        if (!METHODS.includes(method)) continue;
        expect(Object.keys(op.responses ?? {}).length, `${method} ${path}`).toBeGreaterThan(0);
        // Admin routes name the admin key; the health checks name none; the rest inherit the product key.
        if (path.startsWith("/v1/admin/")) expect(JSON.stringify(op.security), `${method} ${path}`).toContain("AdminKey");
        if (path === "/healthz" || path === "/readyz") expect(op.security, `${method} ${path}`).toEqual([]);
      }
    }
  });

  it("only points at schemas and responses it defines", () => {
    const text = readFileSync(new URL("../../../openapi.yaml", import.meta.url), "utf8");
    for (const [, kind, name] of text.matchAll(/#\/components\/(schemas|responses|parameters)\/(\w+)/g)) {
      const defined = (spec.components as Record<string, Record<string, unknown>>)[kind!];
      expect(defined?.[name!], `#/components/${kind}/${name}`).toBeDefined();
    }
  });
});
