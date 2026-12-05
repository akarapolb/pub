/**
 * A charge that happened earlier and is only now being made: one the ledger never got, found by setting it against the
 * product's own records. It is made the way `draw` makes any metered charge, under the same key and for the same credits, so
 * the live copy of it, if that turns up after all, is the same operation and not a second one. The charge is dated when it
 * happened (its entries, `occurred_at` and the event if it has one), and takes from the grants that can pay now.
 *
 * What this adds to `draw` is the rules for when that is faithful, because the ledger has moved on since. A late charge is
 * refused, and nothing is written, when:
 *
 * - `before_account`: it is older than the account. The account's opening balance was read after it, so it has it already.
 * - `cycle_ended`: it is not in the account's current cycle, or that cycle has ended and nothing has begun the next. What the
 *   old cycle's grant held was written off or carried at the boundary, so taking the charge from it now cannot be told from
 *   taking it from the new cycle's.
 * - `expired_since`: a grant that could have paid it has expired since. It is gone, and what it would have taken is not
 *   known.
 *
 * Starting the account over from the books it was moved from is the remedy for all three, and does not depend on them.
 */
import {
  AccountNotFound, InvalidInput, RETIRED_SUFFIX, claim, drawClaimed, drawRequest, getAccount, isDue, iso, keyed, whole,
  type AccountView, type LedgerDb, type Tx,
} from "./ledger.js";
import { prepareUsageEvent, type UsageEventInput } from "./usage-event.js";

const RETIRED_LIKE = `%${RETIRED_SUFFIX}`;

export type LateRefusal = "before_account" | "cycle_ended" | "expired_since";

export interface LateInput {
  account_id: string;
  key: string;
  credits: number;
  /** When the charge happened. */
  at: Date;
  now?: Date;
  /**
   * What the charge was for and how it was priced ([usage-event.ts](./usage-event.ts)), kept with it in the same transaction and dated
   * as it is. A key that is there already keeps the event it has, or none: the first request's stands.
   */
  event?: UsageEventInput | null;
}

export type LateResult =
  | { kind: "applied"; operation_id: string; shortfall: number; balance_after: number }
  /** The key had been used already, for this same charge: nothing was done. */
  | { kind: "present"; operation_id: string }
  | { kind: "refused"; reason: LateRefusal };

/** What a late charge would do, said without doing it. */
export type LateStatus =
  | { kind: "would_apply" }
  | { kind: "present"; operation_id: string }
  | { kind: "refused"; reason: LateRefusal };

/** Checks what is asked and returns the time it is asked at. */
function checked(input: LateInput): Date {
  whole(input.credits, "credits", 1);
  keyed(input.key);
  const now = input.now ?? new Date();
  if (!Number.isFinite(input.at.getTime()) || !Number.isFinite(now.getTime())) throw new InvalidInput("a late charge needs the dates it happened and is made at");
  if (input.at.getTime() > now.getTime()) throw new InvalidInput("a late charge cannot have happened after the time it is made at");
  return now;
}

/** Why the account cannot take a charge dated `at` now, or null if it can. */
async function refusalOf(q: Tx | LedgerDb, a: AccountView, at: Date, now: Date): Promise<LateRefusal | null> {
  if (at < a.created_at) return "before_account";
  if (a.cycle_start !== null && (at < a.cycle_start || isDue(a, now))) return "cycle_ended";
  const [gone] = await q<{ n: number }[]>`
    select 1 as n from ledger_grants
     where account_id = ${a.id} and voided_at is null
       and expires_at > ${iso(at)}::timestamptz and expires_at <= ${iso(now)}::timestamptz
     limit 1`;
  return gone ? "expired_since" : null;
}

/**
 * Makes a charge that was missed, in one transaction under the account's lock. Throws `AccountNotFound` for an account that
 * does not exist or was started over, and `IdempotencyConflict` when the key was used for another charge.
 */
export async function lateDraw(db: LedgerDb, input: LateInput): Promise<LateResult> {
  const now = checked(input);
  // Checked before anything is written, so an event that cannot be kept is refused with nothing done and the caller can go on without it.
  const event = input.event ? prepareUsageEvent(input.event) : null;
  return db.begin(async (tx) => {
    const [a] = await tx<AccountView[]>`
      select id, plan, plan_grant, cycle_start, created_at from ledger_accounts
       where id = ${input.account_id} and product not like ${RETIRED_LIKE} for update`;
    if (!a) throw new AccountNotFound(input.account_id);
    const [used] = await tx<{ id: string }[]>`select id from ledger_operations where account_id = ${a.id} and key = ${input.key}`;
    if (!used) {
      const reason = await refusalOf(tx, a, input.at, now);
      if (reason) return { kind: "refused" as const, reason };
    }
    const draw = { account_id: a.id, key: input.key, credits: input.credits, kind: "usage" as const };
    const c = await claim(tx, { account_id: a.id, key: input.key, kind: "draw", request: drawRequest(draw) });
    if (c.replay) return { kind: "present" as const, operation_id: c.operation_id };
    const r = await drawClaimed(tx, c, draw, { now, at: input.at, event });
    return { kind: "applied" as const, operation_id: r.operation_id, shortfall: r.shortfall, balance_after: r.balance_after };
  });
}

/** What `lateDraw` would do with the same request, without locking or writing anything. */
export async function lateStatus(db: LedgerDb, input: LateInput): Promise<LateStatus> {
  const now = checked(input);
  const a = await getAccount(db, input.account_id);
  const [used] = await db<{ id: string }[]>`select id from ledger_operations where account_id = ${a.id} and key = ${input.key}`;
  if (used) return { kind: "present", operation_id: used.id };
  const reason = await refusalOf(db, a, input.at, now);
  return reason ? { kind: "refused", reason } : { kind: "would_apply" };
}
