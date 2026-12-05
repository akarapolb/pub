/**
 * Credit ledger: grants with expiry and priority, spent soonest-expiring first, one transaction per
 * request, every request idempotent. Takes its database as an argument and imports nothing from the host.
 * A plan's grant is a lot that begins and ends on its own dates; the next cycle's lot is made by whichever
 * comes first after the boundary: a read, a write, or the renewal job.
 */
import { createHash } from "node:crypto";
import type postgres from "postgres";
import { InvalidUsageEvent, insertUsageEvent, prepareUsageEvent, type PreparedUsageEvent, type UsageEventInput } from "./usage-event.js";

export type LedgerDb = postgres.Sql;
export type Tx = postgres.TransactionSql;

/** A plan grants its credits once each cycle. */
export const CYCLE_MS = 30 * 24 * 60 * 60 * 1000;

/**
 * An account that was re-baselined is kept exactly as it was, under this product name, so nothing finds it by the
 * product's own id any more, and a caller that still holds its ledger id is told it is gone (see rebaseline.ts).
 */
export const RETIRED_SUFFIX = "#retired";
const RETIRED_LIKE = `%${RETIRED_SUFFIX}`;

/** What starting an account over adds to its external id: `#<time>#<ledger id>`, as a regular expression. */
export const MOVED_SUFFIX = "#[^#]*#[0-9a-f-]{36}$";

/** The product's own id for an account row: for one that was started over, its external id without what the move added. */
export function ownerOf(product: string, external_id: string): string {
  return product.endsWith(RETIRED_SUFFIX) ? external_id.replace(new RegExp(MOVED_SUFFIX), "") : external_id;
}

export class AccountNotFound extends Error {
  constructor(readonly account_id: string) {
    super(`ledger account ${account_id} does not exist`);
    this.name = "AccountNotFound";
  }
}

/** The key was used before for a different request. */
export class IdempotencyConflict extends Error {
  constructor(readonly key: string) {
    super(`idempotency key "${key}" was already used for a different request`);
    this.name = "IdempotencyConflict";
  }
}

export class InvalidInput extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidInput";
  }
}

/** `import` is the credits an account arrived with from another system's single balance; see import.ts. */
export type GrantSource = "plan" | "topup" | "promo" | "refund" | "adjustment" | "import";

export interface GrantInput {
  account_id: string;
  key: string;
  source: GrantSource;
  credits: number;
  /** Lower is spent first; ties go to the soonest expiry, then the oldest grant. */
  priority?: number;
  effective_at?: Date;
  expires_at?: Date | null;
  /** The start of the cycle a plan grant is for; one plan grant per account and cycle. */
  period_start?: Date;
  now?: Date;
}

interface GrantStored {
  grant_id: string;
  credits: number;
  /** The part of the grant that went to clearing a debt on arrival. */
  repaid: number;
  balance_after: number;
}
export type GrantResult = GrantStored & { operation_id: string; duplicate: boolean };

export interface DrawInput {
  account_id: string;
  key: string;
  credits: number;
  /**
   * `usage` for metered work, which takes the plan grant first because it expires first. `adjustment` for credits taken
   * back (a refund, a clawback), which come off what was bought first: the plan grant is gone at the boundary anyway,
   * so taking it instead would leave a refunded pack to carry. Both can overdraw.
   */
  kind: "usage" | "adjustment";
  now?: Date;
  /**
   * What the charge was for and how it was priced, kept with it in the same transaction ([usage-event.ts](./usage-event.ts)).
   * Only metered work (`kind: "usage"`) has one. A repeat of the key records none: the first request's stands.
   */
  event?: UsageEventInput | null;
}

interface DrawStored {
  credits: number;
  allocations: { grant_id: string; source: string; credits: number }[];
  /** The part no grant could cover, which went on the debt. */
  shortfall: number;
  balance_after: number;
  /** The event kept with the charge, when it came with one. */
  event_id?: string;
  /** When the charge happened, kept only when it was made later than that (see late.ts). */
  occurred_at?: string;
}
export type DrawResult = DrawStored & { operation_id: string; duplicate: boolean };

export interface GrantView {
  id: string;
  source: string;
  amount: number;
  remaining: number;
  priority: number;
  effective_at: Date;
  expires_at: Date | null;
}

export interface Balance {
  /** Spendable credits minus debt; can be negative. */
  balance: number;
  spendable: number;
  debt: number;
  /** Grants that can be spent now, in spending order. */
  grants: GrantView[];
}

export interface Violation {
  kind: "grant_sum_mismatch" | "entry_account_mismatch" | "operation_unfinished" | "operation_net_mismatch" | "usage_event_mismatch";
  detail: string;
}

/** A plan an account starts on: its name, the credits it grants each cycle, and when the first cycle begins. */
export interface PlanChoice {
  name: string;
  credits: number;
  started_at?: Date;
}

export interface AccountRow {
  id: string;
  plan: string | null;
  plan_grant: string | null;
  cycle_start: Date | null;
}

/** An account as a read sees it: the row, and when it was made, which an account that never had a plan falls back to. */
export interface AccountView extends AccountRow {
  created_at: Date;
}

export const iso = (d: Date | null | undefined) => (d ? d.toISOString() : null);

export function whole(value: number, what: string, min: number): void {
  if (!Number.isSafeInteger(value) || value < min) throw new InvalidInput(`${what} must be a whole number of at least ${min}, got ${value}`);
}

export function keyed(key: string): void {
  if (!key) throw new InvalidInput("an idempotency key is required");
}

/**
 * Locks the account so its writers take turns, then claims the key. A repeat returns what the first
 * request produced; the same key with a different request is a conflict.
 */
export async function claim(
  tx: Tx,
  a: { account_id: string; key: string; kind: "grant" | "draw" | "plan"; request: unknown },
): Promise<{ operation_id: string; replay: Record<string, unknown> | null; account: AccountRow }> {
  const [account] = await tx<AccountRow[]>`
    select id, plan, plan_grant, cycle_start from ledger_accounts where id = ${a.account_id} and product not like ${RETIRED_LIKE} for update`;
  if (!account) throw new AccountNotFound(a.account_id);
  const hash = createHash("sha256").update(JSON.stringify(a.request)).digest("hex");
  const [fresh] = await tx<{ id: string }[]>`
    insert into ledger_operations (account_id, key, kind, request_hash)
    values (${a.account_id}, ${a.key}, ${a.kind}, ${hash})
    on conflict (account_id, key) do nothing returning id`;
  if (fresh) return { operation_id: fresh.id, replay: null, account };
  const [prior] = await tx<{ id: string; kind: string; request_hash: string; result: Record<string, unknown> | null }[]>`
    select id, kind, request_hash, result from ledger_operations where account_id = ${a.account_id} and key = ${a.key}`;
  if (!prior || prior.kind !== a.kind || prior.request_hash !== hash || !prior.result) throw new IdempotencyConflict(a.key);
  return { operation_id: prior.id, replay: prior.result, account };
}

/** Records what a request produced, and the credits its entries must add up to. */
export async function finish(tx: Tx, operation_id: string, stored: object, net: number): Promise<void> {
  await tx`update ledger_operations set result = ${tx.json(stored as postgres.JSONValue)}, net = ${net} where id = ${operation_id}`;
}

export interface Entry {
  account_id: string;
  operation_id: string;
  grant_id: string;
  kind: "grant" | "usage" | "adjustment" | "repay" | "expire" | "void" | "forgive";
  delta: number;
  /** When it took effect, which is not always when it was written. */
  at: Date;
}

export async function addEntries(tx: Tx, entries: Entry[]): Promise<void> {
  if (entries.length === 0) return;
  const rows = entries.map((e) => ({ ...e, at: e.at.toISOString() }));
  await tx`insert into ledger_entries ${tx(rows, "account_id", "operation_id", "grant_id", "kind", "delta", "at")}`;
}

/** What an account can spend at `now`: grants already in effect and not yet expired, less any debt. */
async function currentBalance(tx: Tx | LedgerDb, account_id: string, now: Date): Promise<number> {
  const [row] = await tx<{ balance: string }[]>`
    select coalesce(sum(remaining), 0) as balance from ledger_grants
     where account_id = ${account_id}
       and (source = 'overdraft' or (effective_at <= ${iso(now)}::timestamptz and (expires_at is null or expires_at > ${iso(now)}::timestamptz)))`;
  return Number(row?.balance ?? 0);
}

/** Wipes the debt, as a new cycle does. Returns how much there was. */
async function forgiveDebt(tx: Tx, account_id: string, operation_id: string, at: Date): Promise<number> {
  const [debt] = await tx<{ id: string; remaining: string }[]>`
    select id, remaining from ledger_grants where account_id = ${account_id} and source = 'overdraft'`;
  const owed = debt ? -Number(debt.remaining) : 0;
  if (!debt || owed <= 0) return 0;
  await addEntries(tx, [{ account_id, operation_id, grant_id: debt.id, kind: "forgive", delta: owed, at }]);
  await tx`update ledger_grants set remaining = 0 where id = ${debt.id}`;
  return owed;
}

async function addPlanLot(tx: Tx, account_id: string, operation_id: string, at: Date, credits: number): Promise<string> {
  const [g] = await tx<{ id: string }[]>`
    insert into ledger_grants (account_id, source, amount, remaining, effective_at, expires_at, period_start, operation_id)
    values (${account_id}, 'plan', ${credits}, ${credits}, ${iso(at)}::timestamptz, ${iso(new Date(at.getTime() + CYCLE_MS))}::timestamptz,
            ${iso(at)}::timestamptz, ${operation_id})
    returning id`;
  if (!g) throw new Error("plan grant was not stored");
  await addEntries(tx, [{ account_id, operation_id, grant_id: g.id, kind: "grant", delta: credits, at }]);
  return g.id;
}

/**
 * Starts a cycle at `at` on the given plan: the plan grants held now end there (or are cancelled if they had
 * not begun), any debt is forgiven, and a new grant for the cycle begins. Credits that were bought carry.
 */
export async function startCycle(
  tx: Tx,
  a: { account_id: string; operation_id: string; plan: string; credits: number; at: Date; now: Date },
): Promise<{ grant_id: string | null; forgiven: number; voided: number; net: number }> {
  const lots = await tx<{ id: string; effective_at: Date; remaining: string }[]>`
    select id, effective_at, remaining from ledger_grants
     where account_id = ${a.account_id} and source = 'plan' and voided_at is null
       and (expires_at is null or expires_at > ${iso(a.at)}::timestamptz)
     order by id`;
  let voided = 0;
  for (const lot of lots) {
    if (lot.effective_at < a.at) {
      await tx`update ledger_grants set expires_at = ${iso(a.at)}::timestamptz where id = ${lot.id}`;
      continue;
    }
    const left = Number(lot.remaining);
    if (left > 0) await addEntries(tx, [{ account_id: a.account_id, operation_id: a.operation_id, grant_id: lot.id, kind: "void", delta: -left, at: a.now }]);
    await tx`update ledger_grants set remaining = 0, voided_at = ${iso(a.now)}::timestamptz where id = ${lot.id}`;
    voided += left;
  }
  const forgiven = await forgiveDebt(tx, a.account_id, a.operation_id, a.at);
  const grant_id = a.credits > 0 ? await addPlanLot(tx, a.account_id, a.operation_id, a.at, a.credits) : null;
  await tx`update ledger_accounts set plan = ${a.plan}, plan_grant = ${a.credits}, cycle_start = ${iso(a.at)}::timestamptz where id = ${a.account_id}`;
  return { grant_id, forgiven, voided, net: (grant_id ? a.credits : 0) + forgiven - voided };
}

export const isDue = (a: AccountRow, now: Date): boolean =>
  a.plan !== null && a.cycle_start !== null && now.getTime() - a.cycle_start.getTime() >= CYCLE_MS;

/**
 * Begins the cycle the account has reached, if it has reached one: a grant for the latest boundary, with
 * any debt forgiven. Skips boundaries that were never visited. The account must be locked.
 */
export async function renewIfDue(tx: Tx, a: AccountRow, now: Date): Promise<boolean> {
  if (!isDue(a, now) || a.cycle_start === null) return false;
  const boundary = new Date(a.cycle_start.getTime() + Math.floor((now.getTime() - a.cycle_start.getTime()) / CYCLE_MS) * CYCLE_MS);
  const [op] = await tx<{ id: string }[]>`
    insert into ledger_operations (account_id, key, kind, request_hash)
    values (${a.id}, ${`cycle:${iso(boundary)}`}, 'cycle', 'cycle')
    on conflict (account_id, key) do nothing returning id`;
  if (!op) return false;
  const credits = Number(a.plan_grant ?? 0);
  const forgiven = await forgiveDebt(tx, a.id, op.id, boundary);
  const grant_id = credits > 0 ? await addPlanLot(tx, a.id, op.id, boundary, credits) : null;
  await tx`update ledger_accounts set cycle_start = ${iso(boundary)}::timestamptz where id = ${a.id}`;
  await finish(tx, op.id, { period_start: iso(boundary), credits, grant_id, forgiven }, (grant_id ? credits : 0) + forgiven);
  return true;
}

/** The account row, or AccountNotFound. */
export async function getAccount(db: LedgerDb, account_id: string): Promise<AccountView> {
  const [a] = await db<AccountView[]>`
    select id, plan, plan_grant, cycle_start, created_at from ledger_accounts where id = ${account_id} and product not like ${RETIRED_LIKE}`;
  if (!a) throw new AccountNotFound(account_id);
  return a;
}

/** The account a product's own id names, or null if it has not been opened. */
export async function findAccount(db: LedgerDb, product: string, external_id: string): Promise<AccountRow | null> {
  const [a] = await db<AccountRow[]>`
    select id, plan, plan_grant, cycle_start from ledger_accounts where product = ${product} and external_id = ${external_id}`;
  return a ?? null;
}

/** One page of a product's accounts in a stable order; pass the last id back as `after` for the next page. */
export async function listAccounts(
  db: LedgerDb,
  opts: { product: string; after?: string; limit?: number },
): Promise<{ id: string; external_id: string }[]> {
  const limit = Math.max(1, Math.min(opts.limit ?? 500, 5000));
  return db<{ id: string; external_id: string }[]>`
    select id, external_id from ledger_accounts
     where product = ${opts.product} ${opts.after ? db`and id > ${opts.after}` : db``}
     order by id limit ${limit}`;
}

/**
 * Brings an account to `now` before a read: begins its next cycle if the boundary has passed. Returns the account
 * as it stands afterwards, so a read does not have to fetch the row again.
 */
export async function ensureCycle(db: LedgerDb, account_id: string, now: Date): Promise<AccountView> {
  const a = await getAccount(db, account_id);
  if (!isDue(a, now)) return a;
  await db.begin(async (tx) => {
    const [locked] = await tx<AccountRow[]>`select id, plan, plan_grant, cycle_start from ledger_accounts where id = ${account_id} for update`;
    if (locked) await renewIfDue(tx, locked, now);
  });
  return getAccount(db, account_id);
}

/** Opens an account, and starts it on a plan if one is given and it has none yet. Asking again changes nothing. */
export async function openAccount(
  db: LedgerDb,
  a: { product: string; external_id: string; plan?: PlanChoice; now?: Date },
): Promise<{ id: string; created: boolean }> {
  if (!a.product || !a.external_id) throw new InvalidInput("product and external_id are required");
  if (a.plan) {
    if (!a.plan.name) throw new InvalidInput("a plan needs a name");
    whole(a.plan.credits, "the plan's credits", 0);
  }
  const [row] = await db<{ id: string }[]>`
    insert into ledger_accounts (product, external_id) values (${a.product}, ${a.external_id})
    on conflict (product, external_id) do nothing returning id`;
  const [existing] = row ? [row] : await db<{ id: string }[]>`select id from ledger_accounts where product = ${a.product} and external_id = ${a.external_id}`;
  if (!existing) throw new Error(`ledger account ${a.product}/${a.external_id} could not be opened`);
  const id = existing.id;

  const plan = a.plan;
  if (plan) {
    const at = plan.started_at ?? a.now ?? new Date();
    await db.begin(async (tx) => {
      const [locked] = await tx<AccountRow[]>`select id, plan, plan_grant, cycle_start from ledger_accounts where id = ${id} for update`;
      if (!locked || locked.plan) return;
      const [op] = await tx<{ id: string }[]>`
        insert into ledger_operations (account_id, key, kind, request_hash) values (${id}, 'first-cycle', 'plan', 'first-cycle')
        on conflict (account_id, key) do nothing returning id`;
      if (!op) return;
      const r = await startCycle(tx, { account_id: id, operation_id: op.id, plan: plan.name, credits: plan.credits, at, now: at });
      await finish(tx, op.id, { plan: plan.name, credits: plan.credits, period_start: iso(at), grant_id: r.grant_id, forgiven: r.forgiven, voided: r.voided }, r.net);
    });
  }
  return { id, created: Boolean(row) };
}

/** Adds credits. Credits that arrive while the account is in debt clear the debt first. */
export async function grant(db: LedgerDb, input: GrantInput): Promise<GrantResult> {
  whole(input.credits, "credits", 1);
  keyed(input.key);
  const now = input.now ?? new Date();
  const effective = input.effective_at ?? now;
  const expires = input.expires_at ?? null;
  if (input.source === "plan" && !input.period_start) throw new InvalidInput("a plan grant needs period_start");
  if (expires && expires <= effective) throw new InvalidInput("expires_at must be after effective_at");
  const priority = input.priority ?? 0;
  whole(priority, "priority", -32768);

  return db.begin(async (tx) => {
    const c = await claim(tx, {
      account_id: input.account_id, key: input.key, kind: "grant",
      request: {
        op: "grant", source: input.source, credits: input.credits, priority,
        effective_at: iso(input.effective_at), expires_at: iso(expires), period_start: iso(input.period_start),
      },
    });
    if (c.replay) return { ...(c.replay as unknown as GrantStored), operation_id: c.operation_id, duplicate: true };
    await renewIfDue(tx, c.account, now);

    const before = await currentBalance(tx, input.account_id, now);
    const active = effective <= now;
    const [debt] = await tx<{ id: string; remaining: string }[]>`
      select id, remaining from ledger_grants where account_id = ${input.account_id} and source = 'overdraft'`;
    const owed = debt ? Math.max(0, -Number(debt.remaining)) : 0;
    const repaid = active ? Math.min(input.credits, owed) : 0;

    const [g] = await tx<{ id: string }[]>`
      insert into ledger_grants (account_id, source, amount, remaining, priority, effective_at, expires_at, period_start, operation_id)
      values (${input.account_id}, ${input.source}, ${input.credits}, ${input.credits - repaid}, ${priority},
              ${iso(effective)}::timestamptz, ${iso(expires)}::timestamptz, ${iso(input.period_start)}::timestamptz, ${c.operation_id})
      returning id`;
    if (!g) throw new Error("grant was not stored");
    const entries: Entry[] = [{ account_id: input.account_id, operation_id: c.operation_id, grant_id: g.id, kind: "grant", delta: input.credits, at: effective }];
    if (repaid > 0 && debt) {
      entries.push({ account_id: input.account_id, operation_id: c.operation_id, grant_id: g.id, kind: "repay", delta: -repaid, at: now });
      entries.push({ account_id: input.account_id, operation_id: c.operation_id, grant_id: debt.id, kind: "repay", delta: repaid, at: now });
      await tx`update ledger_grants set remaining = remaining + ${repaid} where id = ${debt.id}`;
    }
    await addEntries(tx, entries);

    const stored: GrantStored = { grant_id: g.id, credits: input.credits, repaid, balance_after: before + (active ? input.credits : 0) };
    await finish(tx, c.operation_id, stored, input.credits);
    return { ...stored, operation_id: c.operation_id, duplicate: false };
  });
}

/** What a charge is claimed under, so that a late charge and a live one with the same key are the same request. */
export const drawRequest = (input: Pick<DrawInput, "kind" | "credits">) => ({ op: "draw", kind: input.kind, credits: input.credits });

/**
 * Takes credits off the grants in spending order (see `DrawInput.kind` for the one exception). Never refuses: what
 * no grant covers goes on the debt, and `shortfall` says how much.
 */
export async function draw(db: LedgerDb, input: DrawInput): Promise<DrawResult> {
  whole(input.credits, "credits", 1);
  keyed(input.key);
  const now = input.now ?? new Date();
  // Checked before anything is written, so an event that cannot be kept is refused with nothing done and the caller can charge without it.
  const event = input.event ? prepareUsageEvent(input.event) : null;
  if (event && input.kind !== "usage") throw new InvalidUsageEvent("an event describes metered work: only a usage charge has one");

  return db.begin(async (tx) => {
    const c = await claim(tx, { account_id: input.account_id, key: input.key, kind: "draw", request: drawRequest(input) });
    if (c.replay) return { ...(c.replay as unknown as DrawStored), operation_id: c.operation_id, duplicate: true };
    return drawClaimed(tx, c, input, { now, at: now, event });
  });
}

/**
 * What a charge does once its key is claimed and its account is locked, which `draw` and a late charge (late.ts) share.
 * `now` decides which grants can pay and whether a cycle begins; `at` is the time the charge is dated, which is `now`
 * unless it is late.
 */
export async function drawClaimed(
  tx: Tx,
  c: { operation_id: string; account: AccountRow },
  input: DrawInput,
  ctx: { now: Date; at: Date; event: PreparedUsageEvent | null },
): Promise<DrawResult> {
  const { now, at, event } = ctx;
  await renewIfDue(tx, c.account, now);

  const rows = await tx<{ id: string; source: string; remaining: string }[]>`
    select id, source, remaining from ledger_grants
     where account_id = ${input.account_id}
       and (source = 'overdraft'
            or (remaining > 0 and effective_at <= ${iso(now)}::timestamptz and (expires_at is null or expires_at > ${iso(now)}::timestamptz)))
     order by (source = 'overdraft'), ${input.kind === "adjustment" ? tx`(source = 'plan'),` : tx``} priority, expires_at nulls last, created_at, id`;
  const before = rows.reduce((sum, r) => sum + Number(r.remaining), 0);

  let need = input.credits;
  const allocations: DrawStored["allocations"] = [];
  for (const r of rows) {
    if (need <= 0) break;
    if (r.source === "overdraft") continue;
    const take = Math.min(need, Number(r.remaining));
    allocations.push({ grant_id: r.id, source: r.source, credits: take });
    need -= take;
  }

  const entries: Entry[] = [];
  for (const a of allocations) {
    await tx`update ledger_grants set remaining = remaining - ${a.credits} where id = ${a.grant_id}`;
    entries.push({ account_id: input.account_id, operation_id: c.operation_id, grant_id: a.grant_id, kind: input.kind, delta: -a.credits, at });
  }
  if (need > 0) {
    const [debt] = await tx<{ id: string }[]>`
      insert into ledger_grants (account_id, source, amount, remaining, effective_at, operation_id)
      values (${input.account_id}, 'overdraft', 0, ${-need}, ${iso(now)}::timestamptz, ${c.operation_id})
      on conflict (account_id) where source = 'overdraft'
      do update set remaining = ledger_grants.remaining - ${need}
      returning id`;
    if (!debt) throw new Error("debt was not stored");
    entries.push({ account_id: input.account_id, operation_id: c.operation_id, grant_id: debt.id, kind: input.kind, delta: -need, at });
  }
  await addEntries(tx, entries);
  const event_id = event ? await insertUsageEvent(tx, { account_id: input.account_id, operation_id: c.operation_id, occurred_at: at, credits: input.credits, event }) : null;

  const stored: DrawStored = {
    credits: input.credits, allocations, shortfall: need, balance_after: before - input.credits,
    ...(event_id ? { event_id } : {}), ...(at.getTime() !== now.getTime() ? { occurred_at: iso(at)! } : {}),
  };
  await finish(tx, c.operation_id, stored, -input.credits);
  return { ...stored, operation_id: c.operation_id, duplicate: false };
}

export async function balanceOf(db: LedgerDb, account_id: string, now: Date = new Date()): Promise<Balance> {
  await ensureCycle(db, account_id, now);
  return balanceAt(db, account_id, now);
}

/** The balance at `now` as the grants stand, for a caller that has already brought the account to `now`. */
export async function balanceAt(db: LedgerDb, account_id: string, now: Date): Promise<Balance> {
  const rows = await db<{ id: string; source: string; amount: string; remaining: string; priority: number; effective_at: Date; expires_at: Date | null }[]>`
    select id, source, amount, remaining, priority, effective_at, expires_at from ledger_grants
     where account_id = ${account_id}
       and ((source = 'overdraft' and remaining <> 0)
            or (remaining > 0 and effective_at <= ${iso(now)}::timestamptz and (expires_at is null or expires_at > ${iso(now)}::timestamptz)))
     order by (source = 'overdraft'), priority, expires_at nulls last, created_at, id`;
  const grants = rows
    .filter((r) => r.source !== "overdraft")
    .map((r) => ({ id: r.id, source: r.source, amount: Number(r.amount), remaining: Number(r.remaining), priority: r.priority, effective_at: r.effective_at, expires_at: r.expires_at }));
  const spendable = grants.reduce((sum, g) => sum + g.remaining, 0);
  const debt = rows.filter((r) => r.source === "overdraft").reduce((sum, r) => sum - Number(r.remaining), 0);
  return { balance: spendable - debt, spendable, debt, grants };
}

/** Whether the account can cover `credits` now. Reads only, apart from beginning a cycle that has come due. */
export async function authorize(db: LedgerDb, a: { account_id: string; credits: number; now?: Date }): Promise<{ allowed: boolean; balance: number; shortfall: number }> {
  whole(a.credits, "credits", 0);
  const { balance } = await balanceOf(db, a.account_id, a.now);
  return { allowed: balance >= a.credits, balance, shortfall: Math.max(0, a.credits - balance) };
}

/** Writes off credits left on grants that have expired. Safe to run again and from several workers. */
export async function expireDue(db: LedgerDb, opts: { now?: Date; account_id?: string } = {}): Promise<{ grants: number; credits: number }> {
  const now = opts.now ?? new Date();
  const accounts = await db<{ account_id: string }[]>`
    select distinct account_id from ledger_grants
     where expires_at <= ${iso(now)}::timestamptz and remaining > 0
       ${opts.account_id ? db`and account_id = ${opts.account_id}` : db``}`;
  let grants = 0;
  let credits = 0;
  for (const { account_id } of accounts) {
    await db.begin(async (tx) => {
      await tx`select id from ledger_accounts where id = ${account_id} for update`;
      const due = await tx<{ id: string; remaining: string; expires_at: Date }[]>`
        select id, remaining, expires_at from ledger_grants
         where account_id = ${account_id} and expires_at <= ${iso(now)}::timestamptz and remaining > 0 order by id`;
      for (const g of due) {
        const [op] = await tx<{ id: string }[]>`
          insert into ledger_operations (account_id, key, kind, request_hash)
          values (${account_id}, ${`expire:${g.id}`}, 'expire', 'expire')
          on conflict (account_id, key) do nothing returning id`;
        if (!op) continue;
        const left = Number(g.remaining);
        await addEntries(tx, [{ account_id, operation_id: op.id, grant_id: g.id, kind: "expire", delta: -left, at: g.expires_at }]);
        await tx`update ledger_grants set remaining = 0 where id = ${g.id}`;
        await finish(tx, op.id, { credits: left }, -left);
        grants += 1;
        credits += left;
      }
    });
  }
  return { grants, credits };
}

/**
 * What the balance's grants hold two ways: as stored, and as their entries add up. They differ by exactly what
 * a lost or doubled write would leave, so the gap is the size of the drift.
 */
export async function tally(db: LedgerDb, account_id: string, now: Date = new Date()): Promise<{ stored: number; replayed: number }> {
  const [row] = await db<{ stored: string; replayed: string }[]>`
    select coalesce(sum(g.remaining), 0) as stored, coalesce(sum(coalesce(e.moved, 0)), 0) as replayed
      from ledger_grants g
      left join (select grant_id, sum(delta) as moved from ledger_entries where account_id = ${account_id} group by grant_id) e on e.grant_id = g.id
     where g.account_id = ${account_id}
       and (g.source = 'overdraft' or (g.effective_at <= ${iso(now)}::timestamptz and (g.expires_at is null or g.expires_at > ${iso(now)}::timestamptz)))`;
  return { stored: Number(row?.stored ?? 0), replayed: Number(row?.replayed ?? 0) };
}

/** Checks the books of one account; an empty list means they agree. */
export async function reconcile(db: LedgerDb, account_id: string): Promise<Violation[]> {
  const out: Violation[] = [];

  const drift = await db<{ id: string; remaining: string; entries: string }[]>`
    select g.id, g.remaining, coalesce(sum(e.delta), 0) as entries
      from ledger_grants g left join ledger_entries e on e.grant_id = g.id
     where g.account_id = ${account_id}
     group by g.id having g.remaining <> coalesce(sum(e.delta), 0)`;
  for (const r of drift) out.push({ kind: "grant_sum_mismatch", detail: `grant ${r.id} has ${r.remaining} remaining but its entries add up to ${r.entries}` });

  const foreign = await db<{ id: string }[]>`
    select e.id from ledger_entries e
      join ledger_grants g on g.id = e.grant_id
      join ledger_operations o on o.id = e.operation_id
     where e.account_id = ${account_id} and (g.account_id <> e.account_id or o.account_id <> e.account_id)`;
  for (const r of foreign) out.push({ kind: "entry_account_mismatch", detail: `entry ${r.id} points at another account's grant or operation` });

  const unfinished = await db<{ key: string }[]>`select key from ledger_operations where account_id = ${account_id} and net is null`;
  for (const r of unfinished) out.push({ kind: "operation_unfinished", detail: `operation "${r.key}" has no result` });

  const net = await db<{ key: string; moved: string; recorded: string }[]>`
    select o.key, coalesce(sum(e.delta), 0) as moved, o.net as recorded
      from ledger_operations o left join ledger_entries e on e.operation_id = o.id
     where o.account_id = ${account_id} and o.net is not null
     group by o.id
    having coalesce(sum(e.delta), 0) <> o.net`;
  for (const r of net) out.push({ kind: "operation_net_mismatch", detail: `operation "${r.key}" moved ${r.moved} credits but recorded ${r.recorded}` });

  // A usage event describes one charge: the credits it names are the credits that charge took, and the charge is a draw of this account's.
  const events = await db<{ id: string; credits: string; moved: string }[]>`
    select u.id, u.credits, coalesce(-sum(e.delta) filter (where e.kind = 'usage'), 0) as moved
      from ledger_usage u left join ledger_entries e on e.operation_id = u.operation_id
     where u.account_id = ${account_id}
     group by u.id
    having u.credits <> coalesce(-sum(e.delta) filter (where e.kind = 'usage'), 0)`;
  for (const r of events) out.push({ kind: "usage_event_mismatch", detail: `usage event ${r.id} says ${r.credits} credits but its charge took ${r.moved}` });

  const strays = await db<{ id: string }[]>`
    select u.id from ledger_usage u join ledger_operations o on o.id = u.operation_id
     where u.account_id = ${account_id} and (o.account_id <> u.account_id or o.kind <> 'draw')`;
  for (const r of strays) out.push({ kind: "usage_event_mismatch", detail: `usage event ${r.id} belongs to an operation that is not a charge of this account` });

  return out;
}
