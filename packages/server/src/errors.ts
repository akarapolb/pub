import { HTTPException } from "hono/http-exception";
import { ZodError } from "zod";
import { AccountNotFound, IdempotencyConflict, InvalidInput, InvalidUsageEvent } from "@pub/core/ledger";

export type ErrorStatus = 400 | 401 | 404 | 409 | 413 | 422 | 500 | 503;

/** An error with a code the caller can act on. Anything else that is thrown is described by `describeError`. */
export class ApiError extends Error {
  constructor(
    readonly status: ErrorStatus,
    readonly code: string,
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

export interface ErrorBody {
  error: { code: string; message: string; details?: unknown };
}

const body = (code: string, message: string, details?: unknown): ErrorBody => ({ error: { code, message, ...(details !== undefined ? { details } : {}) } });

const UNREACHABLE = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "CONNECTION_CLOSED", "CONNECTION_ENDED", "CONNECT_TIMEOUT", "CONNECTION_DESTROYED"]);

/** The database cannot be reached or is refusing work for now: a connection error, a shutdown, too many connections. */
export function dbUnavailable(e: unknown): boolean {
  const code = (e as { code?: unknown } | null)?.code;
  return typeof code === "string" && (UNREACHABLE.has(code) || /^(08|53|57P)/.test(code));
}

/** What an error becomes on the wire. What is not recognised is a 500 that says nothing of what went wrong: that is for the log. */
export function describeError(e: unknown): { status: ErrorStatus; body: ErrorBody; internal: boolean } {
  if (e instanceof ApiError) return { status: e.status, body: body(e.code, e.message, e.details), internal: false };
  if (e instanceof ZodError) {
    const issues = e.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
    return { status: 400, body: body("invalid_request", "the request is not valid", issues), internal: false };
  }
  if (e instanceof AccountNotFound) {
    return { status: 404, body: body("account_not_found", `no account "${e.account_id}" in this product: create it with POST /v1/accounts`), internal: false };
  }
  if (e instanceof IdempotencyConflict) return { status: 409, body: body("idempotency_conflict", e.message), internal: false };
  if (e instanceof InvalidInput || e instanceof InvalidUsageEvent) return { status: 422, body: body("invalid_input", e.message), internal: false };
  if (e instanceof HTTPException) return { status: e.status === 413 ? 413 : 400, body: body("bad_request", e.message), internal: false };
  if (dbUnavailable(e)) return { status: 503, body: body("unavailable", "the ledger database is not reachable"), internal: true };
  return { status: 500, body: body("internal", "something went wrong on the server"), internal: true };
}
