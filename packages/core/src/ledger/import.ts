/**
 * Bringing over an account that already has a balance, from a system that keeps one number. The account is opened
 * on its plan in the cycle it is in, and the balance is laid out as grants whose entries add up to it, so that what
 * the ledger does afterwards (spending order, carry-over, renewal, reconcile) works on it as on any other account.
 *
 * One number has to be split into the plan grant, which ends at the boundary, and what was bought, which carries.
 * The old system's own rule is used, so the next boundary gives the same answer in both: the plan grant is spent
 * first, so what is left of it is the grant less the cycle's usage, and the rest of the balance is bought. Credits
 * taken back come off what was bought first.
 */
import { createHash } from "node:crypto";
import { CYCLE_MS, InvalidInput, addEntries, finish, iso, whole, type Entry, type LedgerDb, type Tx } from "./ledger.js";

export interface OpeningStatement {
  product: string;
  external_id: string;
  plan: string;
  /** Credits the plan grants each cycle. */
  plan_grant: number;
  /** When the cycle the account is in began. */
  cycle_start: Date;
  /** What the account holds now; negative is debt. */
  balance: number;
  /** This cycle's top-ups, refunds and promos, less credits taken back; can be negative. */
  adjustments: number;
  /** Credits this cycle's usage has taken, by the old books' own count. It decides how much of the plan grant is left. */
  used: number;
  /** When the statement was taken; the usage entries are dated then. Default now. */
  now?: Date;
}

interface BookedEntry {
  kind: Entry["kind"];
  delta: number;
  at: Date;
}

export interface OpeningLot {
  source: "plan" | "import";
  amount: number;
  remaining: number;
  effective_at: Date;
  expires_at: Date | null;
  period_start: Date | null;
  entries: BookedEntry[];
}

/** What a statement becomes: at most a plan grant, one lot of what was bought, and a debt. */
export interface OpeningBooks {
  plan: OpeningLot | null;
  bought: OpeningLot | null;
  /** Credits owed, with the entries on the debt row: usage, and credits taken back that nothing held. */
  debt: { amount: number; entries: BookedEntry[] } | null;
  /** What every entry adds up to, which is the balance. */
  net: number;
  /** Bought credits that came into the cycle already held: the figure that balances the rest. */
  carried_in: number;
}

const sumOf = (entries: BookedEntry[]) => entries.reduce((total, e) => total + e.delta, 0);

/**
 * Works out the grants and entries a statement stands for. Pure, so every case can be checked without a database.
 *
 * Everything the old books say is kept: the balance exactly, the cycle's adjustments exactly (so a wallet view reads
 * the same), and the plan grant's remainder by the old system's own carry-over rule. What the books do not explain
 * (a balance lower than the grants and usage imply) is booked as usage, so nothing is credited that the balance
 * does not hold.
 */
export function openingBooks(s: OpeningStatement): OpeningBooks {
  const now = s.now ?? new Date();
  if (!s.product || !s.external_id) throw new InvalidInput("product and external_id are required");
  if (!s.plan) throw new InvalidInput("a plan needs a name");
  whole(s.plan_grant, "the plan's credits", 0);
  whole(s.used, "the cycle's usage", 0);
  whole(s.balance, "the balance", Number.MIN_SAFE_INTEGER);
  whole(s.adjustments, "the cycle's adjustments", Number.MIN_SAFE_INTEGER);
  if (Number.isNaN(s.cycle_start.getTime())) throw new InvalidInput("the cycle's start is not a date");
  if (s.cycle_start > now) throw new InvalidInput("the cycle cannot begin after the statement was taken");

  const grant = s.plan_grant;
  const start = s.cycle_start;
  const before = new Date(start.getTime() - 1);

  const spendable = Math.max(s.balance, 0);
  const debt = Math.max(-s.balance, 0);
  const planLeft = Math.min(spendable, Math.max(0, grant - s.used));
  const boughtLeft = spendable - planLeft;

  const topUps = Math.max(0, s.adjustments);
  const takenBack = Math.max(0, -s.adjustments);

  // What the plan grant lost beyond usage was credits taken back that nothing bought could cover.
  const consumed = grant - planLeft;
  const takenFromPlan = Math.min(takenBack, Math.max(0, consumed - Math.min(s.used, grant)));
  const usedFromPlan = consumed - takenFromPlan;

  // Usage the plan grant could not cover is the debt first, then what was bought. Credits taken back that
  // the plan grant could not cover are the rest of the debt, then what was bought.
  const excess = Math.max(0, s.used - grant);
  const debtFromUsage = Math.min(debt, excess);
  const takenFromDebt = Math.min(takenBack - takenFromPlan, debt - debtFromUsage);
  const takenFromBought = takenBack - takenFromPlan - takenFromDebt;
  const usedFromDebt = debt - takenFromDebt;
  // If the lot would need credits that were never there to hold the top-ups, the difference was used too.
  const usedFromBought = Math.max(excess - debtFromUsage, topUps - boughtLeft - takenFromBought);
  const carriedIn = boughtLeft - topUps + takenFromBought + usedFromBought;

  const plan: OpeningLot | null =
    grant > 0
      ? {
          source: "plan",
          amount: grant,
          remaining: planLeft,
          effective_at: start,
          expires_at: new Date(start.getTime() + CYCLE_MS),
          period_start: start,
          entries: [
            { kind: "grant", delta: grant, at: start },
            ...(takenFromPlan > 0 ? [{ kind: "adjustment" as const, delta: -takenFromPlan, at: start }] : []),
            ...(usedFromPlan > 0 ? [{ kind: "usage" as const, delta: -usedFromPlan, at: now }] : []),
          ],
        }
      : null;

  const bought: OpeningLot | null =
    carriedIn + topUps > 0
      ? {
          source: "import",
          amount: carriedIn + topUps,
          remaining: boughtLeft,
          effective_at: carriedIn > 0 ? before : start,
          expires_at: null,
          period_start: null,
          entries: [
            // Dated before the cycle, so a wallet view does not count it among the cycle's adjustments.
            ...(carriedIn > 0 ? [{ kind: "grant" as const, delta: carriedIn, at: before }] : []),
            ...(topUps > 0 ? [{ kind: "grant" as const, delta: topUps, at: start }] : []),
            ...(takenFromBought > 0 ? [{ kind: "adjustment" as const, delta: -takenFromBought, at: start }] : []),
            ...(usedFromBought > 0 ? [{ kind: "usage" as const, delta: -usedFromBought, at: now }] : []),
          ],
        }
      : null;

  const owed =
    debt > 0
      ? {
          amount: debt,
          entries: [
            ...(takenFromDebt > 0 ? [{ kind: "adjustment" as const, delta: -takenFromDebt, at: start }] : []),
            ...(usedFromDebt > 0 ? [{ kind: "usage" as const, delta: -usedFromDebt, at: now }] : []),
          ],
        }
      : null;

  const net = (plan ? sumOf(plan.entries) : 0) + (bought ? sumOf(bought.entries) : 0) + (owed ? sumOf(owed.entries) : 0);
  const books: OpeningBooks = { plan, bought, debt: owed, net, carried_in: carriedIn };

  // The planner's own check: a statement that does not add up must never reach the books.
  const lots = [plan, bought].filter((l): l is OpeningLot => l !== null);
  const wrong =
    net !== s.balance ||
    (owed !== null && sumOf(owed.entries) !== -owed.amount) ||
    lots.some((l) => sumOf(l.entries) !== l.remaining || l.remaining < 0 || l.remaining > l.amount || l.amount <= 0) ||
    [...lots.flatMap((l) => l.entries), ...(owed?.entries ?? [])].some((e) => e.delta === 0);
  if (wrong) throw new Error(`the opening books for ${s.product}/${s.external_id} do not add up to the balance ${s.balance}`);
  return books;
}

export type ImportResult =
  | { imported: true; account_id: string; books: OpeningBooks }
  /** `already_imported`: an earlier import made it. `exists`: it was opened some other way, and is left alone. */
  | { imported: false; account_id: string; reason: "already_imported" | "exists" };

/** A statement checked and worked out, ready to be written, so that the work is done before any transaction begins. */
export interface PreparedImport {
  s: OpeningStatement;
  books: OpeningBooks;
  now: Date;
  statement: Record<string, unknown>;
  hash: string;
}

export function prepareImport(s: OpeningStatement): PreparedImport {
  const books = openingBooks(s);
  const now = s.now ?? new Date();
  const statement = {
    plan: s.plan, plan_grant: s.plan_grant, cycle_start: iso(s.cycle_start), balance: s.balance,
    adjustments: s.adjustments, used: s.used, taken_at: iso(now),
  };
  return { s, books, now, statement, hash: createHash("sha256").update(JSON.stringify(statement)).digest("hex") };
}

/**
 * Opens the account on its plan and cycle and lays the statement's balance out as grants, in one transaction, so
 * an interrupted import leaves nothing behind. An account that exists is never touched: asking again, or racing
 * another importer, changes nothing.
 */
export async function importAccount(db: LedgerDb, s: OpeningStatement): Promise<ImportResult> {
  const prepared = prepareImport(s);
  return db.begin((tx) => importIn(tx, prepared));
}

/** The import, inside a transaction the caller owns. */
export async function importIn(tx: Tx, { s, books, now, statement, hash }: PreparedImport): Promise<ImportResult> {
  const [fresh] = await tx<{ id: string }[]>`
    insert into ledger_accounts (product, external_id, plan, plan_grant, cycle_start)
    values (${s.product}, ${s.external_id}, ${s.plan}, ${s.plan_grant}, ${iso(s.cycle_start)}::timestamptz)
    on conflict (product, external_id) do nothing returning id`;
  if (!fresh) {
    const [existing] = await tx<{ id: string; imported: boolean }[]>`
      select a.id, exists (select 1 from ledger_operations o where o.account_id = a.id and o.key = 'import') as imported
        from ledger_accounts a where a.product = ${s.product} and a.external_id = ${s.external_id}`;
    if (!existing) throw new Error(`ledger account ${s.product}/${s.external_id} could not be imported`);
    return { imported: false as const, account_id: existing.id, reason: existing.imported ? ("already_imported" as const) : ("exists" as const) };
  }
  const account_id = fresh.id;
  const [op] = await tx<{ id: string }[]>`
    insert into ledger_operations (account_id, key, kind, request_hash) values (${account_id}, 'import', 'import', ${hash}) returning id`;
  if (!op) throw new Error("import operation was not stored");

  const entries: Entry[] = [];
  for (const lot of [books.plan, books.bought]) {
    if (!lot) continue;
    const [g] = await tx<{ id: string }[]>`
      insert into ledger_grants (account_id, source, amount, remaining, effective_at, expires_at, period_start, operation_id)
      values (${account_id}, ${lot.source}, ${lot.amount}, ${lot.remaining}, ${iso(lot.effective_at)}::timestamptz, ${iso(lot.expires_at)}::timestamptz,
              ${iso(lot.period_start)}::timestamptz, ${op.id})
      returning id`;
    if (!g) throw new Error("opening grant was not stored");
    for (const e of lot.entries) entries.push({ account_id, operation_id: op.id, grant_id: g.id, kind: e.kind, delta: e.delta, at: e.at });
  }
  if (books.debt) {
    const [d] = await tx<{ id: string }[]>`
      insert into ledger_grants (account_id, source, amount, remaining, effective_at, operation_id)
      values (${account_id}, 'overdraft', 0, ${-books.debt.amount}, ${iso(now)}::timestamptz, ${op.id})
      returning id`;
    if (!d) throw new Error("opening debt was not stored");
    for (const e of books.debt.entries) entries.push({ account_id, operation_id: op.id, grant_id: d.id, kind: e.kind, delta: e.delta, at: e.at });
  }
  await addEntries(tx, entries);
  await finish(tx, op.id, {
    statement,
    plan_left: books.plan?.remaining ?? 0,
    bought_left: books.bought?.remaining ?? 0,
    debt: books.debt?.amount ?? 0,
    carried_in: books.carried_in,
  }, books.net);
  return { imported: true as const, account_id, books };
}
