/**
 * The migrator on empty databases, one per test, so they build their own schemas. Skipped unless TEST_DATABASE_URL names a
 * `*_test` database.
 */
import { randomUUID } from "node:crypto";
import postgres from "postgres";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { SCHEMA_VERSION, migrate } from "./migrate.js";
import { ledgerSchemaSql } from "./schema.js";
import { dbTestsEnabled, testDatabaseUrl } from "./test-ledger-db.js";

describe.skipIf(!dbTestsEnabled)("migrate", () => {
  let admin: postgres.Sql;
  const made: string[] = [];
  const connections: postgres.Sql[] = [];

  /** A connection whose schema is new and empty. */
  async function empty(): Promise<postgres.Sql> {
    const schema = `migrate_test_${randomUUID().slice(0, 8)}`;
    await admin.unsafe(`create schema ${schema}`);
    made.push(schema);
    const db = postgres(testDatabaseUrl!, { max: 4, prepare: false, onnotice: () => {}, connection: { search_path: schema } });
    connections.push(db);
    return db;
  }

  beforeAll(async () => {
    admin = postgres(testDatabaseUrl!, { max: 1, prepare: false, onnotice: () => {} });
    const [row] = await admin<{ name: string }[]>`select current_database() as name`;
    if (!row?.name.endsWith("_test")) throw new Error(`refusing to run against "${row?.name}": the database name must end in _test`);
  });
  afterAll(async () => {
    for (const db of connections) await db.end({ timeout: 5 });
    for (const schema of made) await admin.unsafe(`drop schema if exists ${schema} cascade`);
    await admin.end({ timeout: 5 });
  });

  it("builds the schema on an empty database, once", async () => {
    const db = await empty();
    expect(await migrate(db)).toEqual({ applied: [1], current: SCHEMA_VERSION });
    expect(await migrate(db)).toEqual({ applied: [], current: SCHEMA_VERSION });
    const tables = await db<{ t: string }[]>`select table_name as t from information_schema.tables where table_schema = current_schema() order by 1`;
    expect(tables.map((r) => r.t)).toEqual(["ledger_accounts", "ledger_entries", "ledger_grants", "ledger_operations", "ledger_schema_version", "ledger_usage"]);
    expect(await db`select version from ledger_schema_version`).toHaveLength(1);
  });

  it("leaves a ledger made before versions were kept as it is, and records that it is current", async () => {
    const db = await empty();
    await db.unsafe(ledgerSchemaSql);
    await db`insert into ledger_accounts (product, external_id) values ('p', 'kept')`;
    expect(await migrate(db)).toEqual({ applied: [], current: SCHEMA_VERSION });
    expect(await db`select external_id from ledger_accounts`).toHaveLength(1);
    expect((await db<{ version: number }[]>`select version from ledger_schema_version`).map((r) => r.version)).toEqual([1]);
  });

  it("lets several processes start together and builds it once", async () => {
    const db = await empty();
    const results = await Promise.all([migrate(db), migrate(db), migrate(db), migrate(db)]);
    expect(results.filter((r) => r.applied.length > 0)).toHaveLength(1);
    expect(await db`select version from ledger_schema_version`).toHaveLength(1);
  });
});
