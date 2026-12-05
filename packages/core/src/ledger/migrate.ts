/**
 * Brings a ledger database to the schema this code expects. Each version is applied once, in order, inside one
 * transaction that holds an advisory lock, so several processes starting together agree on who does it.
 */
import { ledgerSchemaSql } from "./schema.js";
import type { LedgerDb } from "./ledger.js";

/** Appended to, never edited: a database that has applied a version does not apply it again. */
const MIGRATIONS: ReadonlyArray<{ version: number; sql: string }> = [{ version: 1, sql: ledgerSchemaSql }];

export const SCHEMA_VERSION = MIGRATIONS[MIGRATIONS.length - 1]!.version;

export interface MigrateResult {
  /** The versions applied by this call; empty when the database was already current. */
  applied: number[];
  current: number;
}

export async function migrate(db: LedgerDb): Promise<MigrateResult> {
  return db.begin(async (tx) => {
    await tx`select pg_advisory_xact_lock(hashtext('ledger_schema'))`;
    await tx.unsafe(`create table if not exists ledger_schema_version (version int primary key, applied_at timestamptz not null default now())`);
    const done = new Set((await tx<{ version: number }[]>`select version from ledger_schema_version`).map((r) => r.version));
    // A ledger made before versions were kept already has the first version's tables.
    if (done.size === 0) {
      const [found] = await tx<{ t: string | null }[]>`select to_regclass('ledger_accounts')::text as t`;
      if (found?.t) {
        await tx`insert into ledger_schema_version (version) values (1)`;
        done.add(1);
      }
    }
    const applied: number[] = [];
    for (const m of MIGRATIONS) {
      if (done.has(m.version)) continue;
      await tx.unsafe(m.sql);
      await tx`insert into ledger_schema_version (version) values (${m.version})`;
      applied.push(m.version);
    }
    return { applied, current: SCHEMA_VERSION };
  });
}
