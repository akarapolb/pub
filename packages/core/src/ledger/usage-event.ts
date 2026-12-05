/**
 * What the ledger keeps of a metered charge beyond its credits: what was metered, what priced it, what it cost the
 * vendor, what it was priced at, and which version of the rates did it. One event per charge, written in the charge's
 * own transaction (see `draw`), so the two stand or fall together and a repeated key records it once.
 *
 * Money is whole micro-dollars. Nothing here knows the host: a model, a price source or a workspace is text the ledger
 * keeps and groups by. Turning the host's own figures (USD as its meter works them out) into micro-dollars is the
 * caller's part, because that is where the host's words are.
 */
import type postgres from "postgres";
import type { Tx } from "./ledger.js";
import { usageSchemaSql } from "./schema.js";

/** The event cannot be recorded as given. Raised before anything is written, so a charge can go ahead without it. */
export class InvalidUsageEvent extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidUsageEvent";
  }
}

export const USAGE_LIMITS = {
  /** The longest text, in characters, of each field and of a dimension's value. */
  meter: 64,
  model: 128,
  rate_card: 160,
  price_source: 32,
  dimension_value: 128,
  /** The most keys in quantities, and in dimensions, and the longest key. */
  keys: 8,
  key_length: 32,
  /** The most bytes of JSON `ref` may take. */
  ref_bytes: 2048,
} as const;

export interface UsageEventInput {
  /** What was metered: "run", "kb_search_embed". */
  meter: string;
  /** What priced it: for a model, the one asked for, which may not be in the rate card. */
  model?: string | null;
  /** The row of the rate card that priced it, which says which version of the rates was charged. */
  rate_card?: string | null;
  /** Where the price came from: "canonical", "account_override", "fallback". */
  price_source: string;
  /** What the vendor charges for it, in whole micro-dollars. */
  vendor_usd_micros: number;
  /** What it was priced at before being rounded up into credits, in whole micro-dollars. */
  price_usd_micros: number;
  /** What was counted: tokens in and out, minutes. Numbers from 0 up. */
  quantities?: Record<string, number>;
  /** Who and what it was for, to group by: workspace, agent. Short text. */
  dimensions?: Record<string, string>;
  /** Anything else worth keeping, as small JSON. */
  ref?: Record<string, unknown> | null;
}

/** An event as it is stored: every field there, nothing left to default. */
export interface PreparedUsageEvent {
  meter: string;
  model: string | null;
  rate_card: string | null;
  price_source: string;
  vendor_usd_micros: number;
  price_usd_micros: number;
  quantities: Record<string, number>;
  dimensions: Record<string, string>;
  ref: Record<string, unknown> | null;
}

/** An event read back. The credits are the charge's own; the margin is the price less the vendor's cost. */
export interface UsageEvent extends PreparedUsageEvent {
  id: string;
  account_id: string;
  operation_id: string;
  occurred_at: Date;
  credits: number;
  margin_usd_micros: number;
}

const KEY = /^[a-z][a-z0-9_]*$/;
const CONTROL = /[\u0000-\u001f\u007f]/;

/**
 * Text as the ledger will keep it, from text that may not be fit to: control characters become spaces, the ends are
 * trimmed, and a long one is cut. Nothing left is nothing (null). What it returns is accepted by `prepareUsageEvent`.
 */
export function tidyText(value: unknown, max: number): string | null {
  if (typeof value !== "string") return null;
  const text = value.replace(/[\u0000-\u001f\u007f]/g, " ").trim().slice(0, max).trim();
  return text === "" ? null : text;
}

function textOf(value: unknown, what: string, max: number): string {
  if (typeof value !== "string") throw new InvalidUsageEvent(`${what} must be text`);
  if (value.length === 0 || value.length > max) throw new InvalidUsageEvent(`${what} must be 1 to ${max} characters, got ${value.length}`);
  if (value !== value.trim() || CONTROL.test(value)) throw new InvalidUsageEvent(`${what} must have no control characters and no space at either end`);
  return value;
}

const optionalText = (value: unknown, what: string, max: number): string | null =>
  value === undefined || value === null ? null : textOf(value, what, max);

const isObject = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);

/** An object with few enough keys, each a short lowercase word. */
function keyed(value: unknown, what: string): Record<string, unknown> {
  if (!isObject(value)) throw new InvalidUsageEvent(`${what} must be an object`);
  const keys = Object.keys(value);
  if (keys.length > USAGE_LIMITS.keys) throw new InvalidUsageEvent(`${what} may have at most ${USAGE_LIMITS.keys} keys, got ${keys.length}`);
  for (const k of keys) {
    if (k.length > USAGE_LIMITS.key_length || !KEY.test(k)) {
      throw new InvalidUsageEvent(`${what} key "${k}" must be lowercase letters, digits and underscores, starting with a letter, at most ${USAGE_LIMITS.key_length} long`);
    }
  }
  return value;
}

function micros(value: unknown, what: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new InvalidUsageEvent(`${what} must be a whole number of micro-dollars, 0 or more, got ${String(value)}`);
  }
  return value;
}

/** Checks an event and puts it in the form it is stored in. Throws `InvalidUsageEvent` for one that cannot be kept. */
export function prepareUsageEvent(input: UsageEventInput): PreparedUsageEvent {
  if (!isObject(input)) throw new InvalidUsageEvent("a usage event must be an object");

  const quantities: Record<string, number> = {};
  for (const [k, v] of Object.entries(keyed(input.quantities ?? {}, "quantities"))) {
    if (typeof v !== "number" || !Number.isFinite(v) || v < 0 || v > Number.MAX_SAFE_INTEGER) {
      throw new InvalidUsageEvent(`quantities.${k} must be a number from 0 to ${Number.MAX_SAFE_INTEGER}, got ${String(v)}`);
    }
    quantities[k] = v;
  }

  const dimensions: Record<string, string> = {};
  for (const [k, v] of Object.entries(keyed(input.dimensions ?? {}, "dimensions"))) dimensions[k] = textOf(v, `dimensions.${k}`, USAGE_LIMITS.dimension_value);

  let ref: Record<string, unknown> | null = null;
  if (input.ref !== undefined && input.ref !== null) {
    let json: string | undefined;
    try {
      json = JSON.stringify(input.ref);
    } catch {
      throw new InvalidUsageEvent("ref must be JSON");
    }
    if (json === undefined || Buffer.byteLength(json) > USAGE_LIMITS.ref_bytes) throw new InvalidUsageEvent(`ref must be an object of at most ${USAGE_LIMITS.ref_bytes} bytes of JSON`);
    const parsed: unknown = JSON.parse(json);
    if (!isObject(parsed)) throw new InvalidUsageEvent("ref must be an object");
    ref = parsed;
  }

  return {
    meter: textOf(input.meter, "meter", USAGE_LIMITS.meter),
    model: optionalText(input.model, "model", USAGE_LIMITS.model),
    rate_card: optionalText(input.rate_card, "rate_card", USAGE_LIMITS.rate_card),
    price_source: textOf(input.price_source, "price_source", USAGE_LIMITS.price_source),
    vendor_usd_micros: micros(input.vendor_usd_micros, "vendor_usd_micros"),
    price_usd_micros: micros(input.price_usd_micros, "price_usd_micros"),
    quantities,
    dimensions,
    ref,
  };
}

/** Writes the event of a charge inside the charge's transaction. Returns its id. */
export async function insertUsageEvent(
  tx: Tx,
  a: { account_id: string; operation_id: string; occurred_at: Date; credits: number; event: PreparedUsageEvent },
): Promise<string> {
  const e = a.event;
  const [row] = await tx<{ id: string }[]>`
    insert into ledger_usage (account_id, operation_id, occurred_at, meter, model, rate_card, price_source, credits,
                              vendor_usd_micros, price_usd_micros, quantities, dimensions, ref)
    values (${a.account_id}, ${a.operation_id}, ${a.occurred_at.toISOString()}::timestamptz, ${e.meter}, ${e.model}, ${e.rate_card}, ${e.price_source},
            ${a.credits}, ${e.vendor_usd_micros}, ${e.price_usd_micros}, ${tx.json(e.quantities)}, ${tx.json(e.dimensions)},
            ${e.ref === null ? null : tx.json(e.ref as postgres.JSONValue)})
    returning id`;
  if (!row) throw new Error("usage event was not stored");
  return row.id;
}

const USAGE_SCHEMA_LOCK = 7272002;

/** Whether the ledger has the table usage events go in. */
export async function hasUsageEvents(db: postgres.Sql): Promise<boolean> {
  const [r] = await db<{ t: string | null }[]>`select to_regclass('ledger_usage')::text as t`;
  return Boolean(r?.t);
}

/**
 * Makes the usage table in a ledger that was made before it existed. A ledger that has it needs no DDL, so a database
 * role that may only read and write can start; two processes making it at once take turns.
 */
export async function ensureUsageSchema(db: postgres.Sql): Promise<void> {
  if (await hasUsageEvents(db)) return;
  await db.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(${USAGE_SCHEMA_LOCK})`;
    await tx.unsafe(usageSchemaSql);
  });
}
