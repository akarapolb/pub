/**
 * Reading usage events: what was metered, what it cost the vendor, what it was priced at and what that left, over a window,
 * for a product or one of its accounts, by meter, model, rate-card version, price source, account, day or any dimension.
 * It only reads. An account that was started over (rebaseline.ts) keeps its events under its retired name, and they count
 * here under the product's own id, because the usage happened whatever became of the books.
 */
import type postgres from "postgres";
import { InvalidInput, MOVED_SUFFIX, RETIRED_SUFFIX, type LedgerDb } from "./ledger.js";
import type { UsageEvent } from "./usage-event.js";

/** A piece of SQL that goes inside a query. */
type Fragment = postgres.PendingQuery<postgres.Row[]>;

export type UsageGroupBy = "meter" | "model" | "price_source" | "rate_card" | "account" | "day" | `dimension:${string}`;

export interface UsageQuery {
  product: string;
  /** From this moment on, and before `until`. */
  since?: Date;
  until?: Date;
  /** One account, by the product's own id. */
  account?: string;
  meter?: string;
  model?: string;
  price_source?: string;
  rate_card?: string;
  /** One row for each value of this; without it, the total only. */
  group_by?: UsageGroupBy;
  /** The quantities to add up, by name. Default: the four token counts. */
  quantities?: string[];
  /** The most rows returned, the largest by credits first (a `day` is in date order). Default 100. */
  limit?: number;
}

export interface UsageTotals {
  events: number;
  credits: number;
  vendor_usd_micros: number;
  price_usd_micros: number;
  /** The price less what the vendor charges, added up from each event's own. */
  margin_usd_micros: number;
  quantities: Record<string, number>;
}

export interface UsageRow extends UsageTotals {
  /** The value this row is for; null for events that have none of it (no model, no such dimension). */
  key: string | null;
}

/** How much of what was charged has an event, so a reader knows how far to trust a total. */
export interface UsageCoverage {
  /** Metered charges in the window, whatever they came with, and the credits they took. */
  charges: number;
  charged_credits: number;
  /** The ones that came with an event. */
  described: number;
  described_credits: number;
}

export interface UsageReport {
  query: { product: string; since: string | null; until: string | null; account: string | null; group_by: UsageGroupBy | null; quantities: string[]; limit: number };
  total: UsageTotals;
  rows: UsageRow[];
  /** There were more groups than `limit`. */
  truncated: boolean;
  /** Over the same product, account and window; the meter, model and the like do not narrow it. */
  coverage: UsageCoverage;
}

export const DEFAULT_QUANTITIES = ["input_tokens", "output_tokens", "cache_read_tokens", "cache_write_tokens"];
const NAME = /^[a-z][a-z0-9_]{0,31}$/;
const MAX_LIMIT = 1000;
const MAX_QUANTITIES = 8;

function checked(q: UsageQuery) {
  if (!q.product || q.product.endsWith(RETIRED_SUFFIX)) throw new InvalidInput(`product must be a product's own name, got "${q.product}"`);
  for (const [name, d] of [["since", q.since], ["until", q.until]] as const) {
    if (d !== undefined && !(d instanceof Date && Number.isFinite(d.getTime()))) throw new InvalidInput(`${name} must be a valid date`);
  }
  if (q.since && q.until && q.since > q.until) throw new InvalidInput("since must not be after until");
  const group = q.group_by ?? null;
  if (group !== null) {
    const plain = ["meter", "model", "price_source", "rate_card", "account", "day"].includes(group);
    if (!plain && !(group.startsWith("dimension:") && NAME.test(group.slice("dimension:".length)))) {
      throw new InvalidInput(`cannot group by "${group}": use meter, model, price_source, rate_card, account, day or dimension:<name>`);
    }
  }
  const quantities = [...new Set(q.quantities ?? DEFAULT_QUANTITIES)];
  if (quantities.length > MAX_QUANTITIES || quantities.some((k) => !NAME.test(k))) {
    throw new InvalidInput(`quantities must be at most ${MAX_QUANTITIES} names of lowercase letters, digits and underscores`);
  }
  const limit = q.limit ?? 100;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new InvalidInput(`limit must be a whole number from 1 to ${MAX_LIMIT}`);
  return { group, quantities, limit };
}

/** A sum the database sent as text, as a number that is exact. */
function exact(value: unknown, what: string): number {
  const n = Number(value);
  if (!Number.isFinite(n) || Math.abs(n) > Number.MAX_SAFE_INTEGER) throw new RangeError(`${what} is too large to read as a number: ${String(value)}`);
  return n;
}

/**
 * Usage events added up over a window. The total, the rows and the coverage are read in one snapshot, so they agree with
 * each other however busy the ledger is.
 */
export async function usageReport(db: LedgerDb, q: UsageQuery): Promise<UsageReport> {
  const { group, quantities, limit } = checked(q);
  return db.begin("isolation level repeatable read, read only", async (tx) => {
    // The product's own id for an account: for one that was started over, its external id without what the move added.
    const owner = tx`(case when a.product like ${`%${RETIRED_SUFFIX}`} then regexp_replace(a.external_id, ${MOVED_SUFFIX}, '') else a.external_id end)`;
    const inProduct = tx`(a.product = ${q.product} or a.product = ${q.product + RETIRED_SUFFIX})`;
    const ofAccount = q.account !== undefined ? tx`${owner} = ${q.account}` : null;
    const and = (parts: Array<Fragment | null>) => parts.filter((p): p is Fragment => p !== null).reduce((all, p) => tx`${all} and ${p}`);

    const where = and([
      inProduct,
      ofAccount,
      q.meter !== undefined ? tx`u.meter = ${q.meter}` : null,
      q.model !== undefined ? tx`u.model = ${q.model}` : null,
      q.price_source !== undefined ? tx`u.price_source = ${q.price_source}` : null,
      q.rate_card !== undefined ? tx`u.rate_card = ${q.rate_card}` : null,
      q.since ? tx`u.occurred_at >= ${q.since}` : null,
      q.until ? tx`u.occurred_at < ${q.until}` : null,
    ]);

    const key =
      group === null ? tx`null::text`
      : group === "meter" ? tx`u.meter`
      : group === "model" ? tx`u.model`
      : group === "price_source" ? tx`u.price_source`
      : group === "rate_card" ? tx`u.rate_card`
      : group === "account" ? owner
      : group === "day" ? tx`to_char(u.occurred_at at time zone 'UTC', 'YYYY-MM-DD')`
      : tx`u.dimensions ->> ${group.slice("dimension:".length)}`;

    const sums = tx`count(*)::int as events, coalesce(sum(u.credits), 0) as credits, coalesce(sum(u.vendor_usd_micros), 0) as vendor,
                    coalesce(sum(u.price_usd_micros), 0) as price, coalesce(sum(u.margin_usd_micros), 0) as margin`;
    type Sums = { events: number; credits: string; vendor: string; price: string; margin: string };
    const totals = (r: Sums | undefined, counted: Record<string, number>): UsageTotals => ({
      events: r?.events ?? 0,
      credits: exact(r?.credits ?? 0, "credits"),
      vendor_usd_micros: exact(r?.vendor ?? 0, "the vendor's cost"),
      price_usd_micros: exact(r?.price ?? 0, "the price"),
      margin_usd_micros: exact(r?.margin ?? 0, "the margin"),
      quantities: counted,
    });

    const [totalRow] = await tx<Sums[]>`select ${sums} from ledger_usage u join ledger_accounts a on a.id = u.account_id where ${where}`;
    const grouped = group === null ? [] : await tx<(Sums & { key: string | null })[]>`
      select ${key} as key, ${sums} from ledger_usage u join ledger_accounts a on a.id = u.account_id
       where ${where}
       group by 1
       order by ${group === "day" ? tx`1 asc` : tx`3 desc, 1 asc nulls last`}
       limit ${limit + 1}`;

    // What was counted, for every group, so a row and the total add up from the same figures.
    const counted = quantities.length === 0 ? [] : await tx<{ key: string | null; name: string; total: string }[]>`
      select ${key} as key, q.key as name, sum(q.value::numeric) as total
        from ledger_usage u join ledger_accounts a on a.id = u.account_id, jsonb_each_text(u.quantities) q
       where ${where} and q.key in ${tx(quantities)}
       group by 1, 2`;
    const none = () => Object.fromEntries(quantities.map((n) => [n, 0])) as Record<string, number>;
    const quantitiesOf = (k: string | null) => {
      const out = none();
      for (const c of counted) if (c.key === k) out[c.name] = exact(c.total, `the total of ${c.name}`);
      return out;
    };
    const quantitiesAll = () => {
      const out = none();
      for (const c of counted) out[c.name] = (out[c.name] ?? 0) + exact(c.total, `the total of ${c.name}`);
      return out;
    };

    const [cov] = await tx<{ charges: number; credits: string; described: number; described_credits: string }[]>`
      select count(*)::int as charges, coalesce(sum(c.credits), 0) as credits,
             (count(*) filter (where u.id is not null))::int as described,
             coalesce(sum(c.credits) filter (where u.id is not null), 0) as described_credits
        from (select o.id, sum(-e.delta) as credits
                from ledger_operations o
                join ledger_entries e on e.operation_id = o.id
                join ledger_accounts a on a.id = o.account_id
               where o.kind = 'draw' and e.kind = 'usage'
                 and ${and([inProduct, ofAccount, q.since ? tx`e.at >= ${q.since}` : null, q.until ? tx`e.at < ${q.until}` : null])}
               group by o.id) c
        left join ledger_usage u on u.operation_id = c.id`;

    return {
      query: {
        product: q.product, since: q.since?.toISOString() ?? null, until: q.until?.toISOString() ?? null, account: q.account ?? null,
        group_by: group, quantities, limit,
      },
      total: totals(totalRow, quantitiesAll()),
      rows: grouped.slice(0, limit).map((r) => ({ key: r.key, ...totals(r, quantitiesOf(r.key)) })),
      truncated: grouped.length > limit,
      coverage: {
        charges: cov?.charges ?? 0,
        charged_credits: exact(cov?.credits ?? 0, "charged credits"),
        described: cov?.described ?? 0,
        described_credits: exact(cov?.described_credits ?? 0, "described credits"),
      },
    };
  });
}

/** The events kept for one account (by its ledger id), newest first. */
export async function listUsage(db: LedgerDb, account_id: string, opts: { limit?: number; before?: Date } = {}): Promise<UsageEvent[]> {
  const limit = opts.limit ?? 50;
  if (!Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw new InvalidInput(`limit must be a whole number from 1 to ${MAX_LIMIT}`);
  const rows = await db<Record<string, unknown>[]>`
    select id, account_id, operation_id, occurred_at, meter, model, rate_card, price_source, credits, vendor_usd_micros, price_usd_micros,
           margin_usd_micros, quantities, dimensions, ref
      from ledger_usage
     where account_id = ${account_id} ${opts.before ? db`and occurred_at < ${opts.before}` : db``}
     order by occurred_at desc, id
     limit ${limit}`;
  return rows.map((r) => ({
    id: r.id as string,
    account_id: r.account_id as string,
    operation_id: r.operation_id as string,
    occurred_at: r.occurred_at as Date,
    meter: r.meter as string,
    model: r.model as string | null,
    rate_card: r.rate_card as string | null,
    price_source: r.price_source as string,
    credits: exact(r.credits, "credits"),
    vendor_usd_micros: exact(r.vendor_usd_micros, "the vendor's cost"),
    price_usd_micros: exact(r.price_usd_micros, "the price"),
    margin_usd_micros: exact(r.margin_usd_micros, "the margin"),
    quantities: r.quantities as Record<string, number>,
    dimensions: r.dimensions as Record<string, string>,
    ref: r.ref as Record<string, unknown> | null,
  }));
}
