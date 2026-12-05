/**
 * A throwaway schema for the ledger tests. They run only when TEST_DATABASE_URL is set, and refuse to
 * go on unless that names a database ending in `_test`. Each file builds its own schema and drops it after.
 */
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { ledgerSchemaSql } from "./schema.js";

export const testDatabaseUrl = process.env.TEST_DATABASE_URL;
export const dbTestsEnabled = Boolean(testDatabaseUrl);

let admin: postgres.Sql | null = null;
let db: postgres.Sql | null = null;
let schema = "";

export async function connectLedgerTestDb(max = 20): Promise<postgres.Sql> {
  admin = postgres(testDatabaseUrl!, { max: 1, prepare: false, onnotice: () => {} });
  const [row] = await admin<{ name: string }[]>`select current_database() as name`;
  if (!row?.name.endsWith("_test")) {
    await admin.end({ timeout: 5 });
    throw new Error(`refusing to run ledger tests against "${row?.name}": the database name must end in _test`);
  }
  schema = `ledger_test_${randomUUID().slice(0, 8)}`;
  await admin.unsafe(`create schema ${schema}`);
  db = postgres(testDatabaseUrl!, { max, prepare: false, onnotice: () => {}, connection: { search_path: schema } });
  await db.unsafe(ledgerSchemaSql);
  return db;
}

export async function disconnectLedgerTestDb(): Promise<void> {
  await db?.end({ timeout: 5 });
  if (admin && schema) await admin.unsafe(`drop schema if exists ${schema} cascade`);
  await admin?.end({ timeout: 5 });
  db = null;
  admin = null;
  schema = "";
}
