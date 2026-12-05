/**
 * Plans and cycles on top of the ledger: changing an account's plan, the renewal job, and the wallet as
 * a customer sees it. Every cycle grant is a lot of its own, so what carries over is whatever was bought.
 */
import {
  CYCLE_MS, InvalidInput, balanceAt, claim, ensureCycle, finish, iso, keyed, reconcile, renewIfDue, startCycle, tally, whole,
  type AccountRow, type AccountView, type LedgerDb, type Violation,
} from "./ledger.js";

export interface PlanInput {
  account_id: string;
  key: string;
  plan: string;
  /** Credits the plan grants each cycle. */
  credits: number;
  /**
   * Start a cycle now, as a purchase does: the grant held ends, a new one begins, bought credits carry and any
   * debt is forgiven. Without it only the plan changes, and the next cycle grants the new credits.
   */
  new_cycle?: boolean;
  now?: Date;
}

interface PlanStored {
  plan: string;
  credits: number;
  period_start: string | null;
  grant_id: string | null;
  /** Debt wiped by the new cycle. */
  forgiven: number;
  /** Credits of a plan grant that had not begun and was cancelled. */
  voided: number;
}
export type PlanResult = PlanStored & { operation_id: string; duplicate: boolean };

export interface WalletView {
  plan: string | null;
  /** The plan's credits per cycle. */
  grant: number;
  period_start: Date;
  /** Top-ups, promos and refunds this cycle, less credits taken back; can be negative. */
  adjustments: number;
  effective_grant: number;
  /** Effective grant less the balance, never below zero. */
  used: number;
  balance: number;
}

export async function setPlan(db: LedgerDb, input: PlanInput): Promise<PlanResult> {
  keyed(input.key);
  if (!input.plan) throw new InvalidInput("a plan needs a name");
  whole(input.credits, "the plan's credits", 0);
  const now = input.now ?? new Date();

  return db.begin(async (tx) => {
    const c = await claim(tx, {
      account_id: input.account_id, key: input.key, kind: "plan",
      request: { op: "plan", plan: input.plan, credits: input.credits, new_cycle: Boolean(input.new_cycle) },
    });
    if (c.replay) return { ...(c.replay as unknown as PlanStored), operation_id: c.operation_id, duplicate: true };
    await renewIfDue(tx, c.account, now);

    if (input.new_cycle) {
      const r = await startCycle(tx, { account_id: input.account_id, operation_id: c.operation_id, plan: input.plan, credits: input.credits, at: now, now });
      const stored: PlanStored = { plan: input.plan, credits: input.credits, period_start: iso(now), grant_id: r.grant_id, forgiven: r.forgiven, voided: r.voided };
      await finish(tx, c.operation_id, stored, r.net);
      return { ...stored, operation_id: c.operation_id, duplicate: false };
    }

    const [account] = await tx<AccountRow[]>`select id, plan, plan_grant, cycle_start from ledger_accounts where id = ${input.account_id}`;
    if (!account?.plan) throw new InvalidInput("the account has no plan yet: start one with new_cycle");
    await tx`update ledger_accounts set plan = ${input.plan}, plan_grant = ${input.credits} where id = ${input.account_id}`;
    const stored: PlanStored = { plan: input.plan, credits: input.credits, period_start: null, grant_id: null, forgiven: 0, voided: 0 };
    await finish(tx, c.operation_id, stored, 0);
    return { ...stored, operation_id: c.operation_id, duplicate: false };
  });
}

export interface RenewResult {
  /** Accounts that had reached a boundary when the job looked. */
  examined: number;
  renewed: number;
  /** Accounts whose renewal failed, by ledger id and by the product's own; the job went on with the rest. */
  failed: { account_id: string; external_id: string; message: string }[];
}

/**
 * Begins the next cycle of every account that has reached one. Reads and writes do the same on their own, so
 * this matters for accounts nobody touches. Safe to run again and from several workers. One account failing
 * does not stop the others.
 */
export async function renew(db: LedgerDb, opts: { now?: Date; account_id?: string; product?: string } = {}): Promise<RenewResult> {
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - CYCLE_MS);
  const due = await db<{ id: string; external_id: string }[]>`
    select id, external_id from ledger_accounts
     where plan is not null and cycle_start <= ${iso(cutoff)}::timestamptz
       ${opts.account_id ? db`and id = ${opts.account_id}` : db``}
       ${opts.product ? db`and product = ${opts.product}` : db``}`;
  let renewed = 0;
  const failed: RenewResult["failed"] = [];
  for (const { id, external_id } of due) {
    try {
      await db.begin(async (tx) => {
        const [locked] = await tx<AccountRow[]>`select id, plan, plan_grant, cycle_start from ledger_accounts where id = ${id} for update`;
        if (locked && (await renewIfDue(tx, locked, now))) renewed += 1;
      });
    } catch (e) {
      failed.push({ account_id: id, external_id, message: (e as Error).message });
    }
  }
  return { examined: due.length, renewed, failed };
}

/** Where the cycle `now` falls in began, for an account already brought to `now`. */
async function cycleStartAt(db: LedgerDb, a: AccountView, now: Date): Promise<Date> {
  if (a.cycle_start && a.cycle_start <= now) return a.cycle_start;
  // `now` is before the latest cycle began: find the grant of the cycle it falls in.
  const [lot] = await db<{ effective_at: Date }[]>`
    select effective_at from ledger_grants
     where account_id = ${a.id} and source = 'plan' and voided_at is null and effective_at <= ${iso(now)}::timestamptz
     order by effective_at desc limit 1`;
  return lot?.effective_at ?? a.created_at;
}

/** When the cycle that `now` falls in began: the account's first cycle, or its creation if it never had a plan. */
export async function periodStart(db: LedgerDb, account_id: string, now: Date = new Date()): Promise<Date> {
  return cycleStartAt(db, await ensureCycle(db, account_id, now), now);
}

export interface Parity {
  /** What the balance's grants hold as stored, and as their entries add up; they differ by the size of any drift. */
  stored: number;
  replayed: number;
  grant: number;
  adjustments: number;
  /** What this cycle's usage came to. */
  used: number;
  /** Everything `reconcile` finds wrong anywhere in the account's books. */
  violations: Violation[];
}

/** The account's books checked, with the figures a report of drift needs. */
export async function parity(db: LedgerDb, account_id: string, now: Date = new Date()): Promise<Parity> {
  const view = await walletView(db, account_id, now);
  const [{ stored, replayed }, usage, violations] = await Promise.all([
    tally(db, account_id, now),
    db<{ total: string }[]>`
      select coalesce(-sum(delta), 0) as total from ledger_entries
       where account_id = ${account_id} and kind = 'usage'
         and at >= ${iso(view.period_start)}::timestamptz and at <= ${iso(now)}::timestamptz`,
    reconcile(db, account_id),
  ]);
  return { stored, replayed, grant: view.grant, adjustments: view.adjustments, used: Number(usage[0]?.total ?? 0), violations };
}

/** This cycle's top-ups, promos and refunds, less credits taken back. */
async function adjustmentsSince(db: LedgerDb, account_id: string, start: Date, now: Date): Promise<number> {
  const [adj] = await db<{ total: string }[]>`
    select coalesce(sum(e.delta), 0) as total
      from ledger_entries e join ledger_grants g on g.id = e.grant_id
     where e.account_id = ${account_id}
       and e.at >= ${iso(start)}::timestamptz and e.at <= ${iso(now)}::timestamptz
       and (e.kind = 'adjustment' or (e.kind = 'grant' and g.source <> 'plan'))`;
  return Number(adj?.total ?? 0);
}

/** Two round trips: the account brought to `now`, then its balance and its cycle's adjustments side by side. */
export async function walletView(db: LedgerDb, account_id: string, now: Date = new Date()): Promise<WalletView> {
  const a = await ensureCycle(db, account_id, now);
  const start = await cycleStartAt(db, a, now);
  const [{ balance }, adjustments] = await Promise.all([balanceAt(db, account_id, now), adjustmentsSince(db, account_id, start, now)]);
  const grant = Number(a.plan_grant ?? 0);
  const effective = grant + adjustments;
  return { plan: a.plan, grant, period_start: start, adjustments, effective_grant: effective, used: Math.max(0, effective - balance), balance };
}
