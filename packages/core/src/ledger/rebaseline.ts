/**
 * Starting an account over from the old system's books as they stand now, for an account that has fallen out of step
 * with them. Nothing is deleted or rewritten: the account is retired as it is (its grants, entries and operations stay
 * exactly as they were, under another name, where nothing finds it) and a new one is imported in its place. The old
 * account's window sums can then never be counted with the new one's, and its history is there to be read.
 *
 * Whoever still holds the retired account's ledger id is told it no longer exists (`AccountNotFound`), and asks again
 * by the product's id, which now names the new account.
 */
import { RETIRED_SUFFIX, InvalidInput, finish, iso, type LedgerDb } from "./ledger.js";
import { importIn, prepareImport, type OpeningBooks, type OpeningStatement } from "./import.js";

export type RebaselineResult =
  | { kind: "rebaselined"; account_id: string; retired_id: string; retired_as: string; books: OpeningBooks }
  /** The ledger had no such account, so it was imported. */
  | { kind: "imported"; account_id: string; books: OpeningBooks }
  /** The account is not the one the caller looked at: someone replaced it first. It is left alone. */
  | { kind: "already"; account_id: string };

/**
 * Retires the account the statement names, if it is the one `expect_id` says (any, if none is said), and imports the
 * statement in its place, in one transaction. A statement the ledger cannot hold is refused before anything is touched.
 */
export async function rebaselineAccount(db: LedgerDb, s: OpeningStatement, o: { expect_id?: string } = {}): Promise<RebaselineResult> {
  if (s.product.endsWith(RETIRED_SUFFIX)) throw new InvalidInput(`a product's name cannot end in ${RETIRED_SUFFIX}`);
  const prepared = prepareImport(s);

  return db.begin(async (tx) => {
    const [old] = await tx<{ id: string; plan: string | null; plan_grant: string | null; cycle_start: Date | null }[]>`
      select id, plan, plan_grant, cycle_start from ledger_accounts
       where product = ${s.product} and external_id = ${s.external_id} for update`;
    if (old && o.expect_id !== undefined && old.id !== o.expect_id) return { kind: "already" as const, account_id: old.id };

    let retired_as: string | null = null;
    if (old) {
      retired_as = `${s.external_id}#${prepared.now.toISOString()}#${old.id}`;
      // No plan, so no renewal will ever touch it.
      await tx`
        update ledger_accounts
           set product = ${s.product + RETIRED_SUFFIX}, external_id = ${retired_as}, plan = null, plan_grant = null, cycle_start = null
         where id = ${old.id}`;
    }

    const r = await importIn(tx, prepared);
    // Another caller got there between our look and our lock: the account is theirs.
    if (!r.imported) return { kind: "already" as const, account_id: r.account_id };
    if (!old || !retired_as) return { kind: "imported" as const, account_id: r.account_id, books: r.books };

    const [note] = await tx<{ id: string }[]>`
      insert into ledger_operations (account_id, key, kind, request_hash) values (${old.id}, 'retired', 'import', 'retired') returning id`;
    if (!note) throw new Error("the note on the retired account was not stored");
    await finish(tx, note.id, {
      retired_as, retired_at: iso(prepared.now), replaced_by: r.account_id, plan: old.plan, plan_grant: old.plan_grant, cycle_start: iso(old.cycle_start),
    }, 0);
    return { kind: "rebaselined" as const, account_id: r.account_id, retired_id: old.id, retired_as, books: r.books };
  });
}
