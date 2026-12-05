import { describe, expect, it } from "vitest";
import { z } from "zod";
import { AccountNotFound, IdempotencyConflict, InvalidInput } from "@pub/core/ledger";
import { ApiError, dbUnavailable, describeError } from "./errors.js";

describe("describeError", () => {
  it("passes an ApiError through as it was made", () => {
    expect(describeError(new ApiError(404, "unknown_plan", "no plan gold", { x: 1 }))).toEqual({
      status: 404,
      body: { error: { code: "unknown_plan", message: "no plan gold", details: { x: 1 } } },
      internal: false,
    });
  });

  it("says where a request is wrong", () => {
    const parsed = z.object({ a: z.object({ b: z.number() }) }).safeParse({ a: { b: "x" } });
    if (parsed.success) throw new Error("expected a failure");
    const d = describeError(parsed.error);
    expect(d.status).toBe(400);
    expect(d.body.error).toMatchObject({ code: "invalid_request", details: [{ path: "a.b" }] });
  });

  it("maps what the ledger refuses to codes a caller can act on", () => {
    expect(describeError(new AccountNotFound("a-1"))).toMatchObject({ status: 404, body: { error: { code: "account_not_found" } } });
    expect(describeError(new AccountNotFound("a-1")).body.error.message).toContain("a-1");
    expect(describeError(new IdempotencyConflict("k"))).toMatchObject({ status: 409, body: { error: { code: "idempotency_conflict" } } });
    expect(describeError(new InvalidInput("credits must be whole"))).toMatchObject({ status: 422, body: { error: { code: "invalid_input", message: "credits must be whole" } } });
  });

  it("says a database that cannot be reached is unavailable, and logs it", () => {
    for (const code of ["ECONNREFUSED", "CONNECTION_CLOSED", "57P03", "53300", "08006"]) {
      expect(dbUnavailable(Object.assign(new Error("db"), { code }))).toBe(true);
      expect(describeError(Object.assign(new Error("db"), { code }))).toMatchObject({ status: 503, internal: true });
    }
    expect(dbUnavailable(Object.assign(new Error("db"), { code: "23505" }))).toBe(false);
  });

  it("tells a caller nothing of an error it does not know", () => {
    const d = describeError(new Error("password authentication failed for user postgres at 10.0.0.5"));
    expect(d).toMatchObject({ status: 500, internal: true, body: { error: { code: "internal" } } });
    expect(JSON.stringify(d.body)).not.toContain("10.0.0.5");
  });
});
