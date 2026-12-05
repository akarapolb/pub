/** A throwaway ledger schema for tests that need a real Postgres. They run only when TEST_DATABASE_URL names a database ending in `_test`. */
export { connectLedgerTestDb, disconnectLedgerTestDb, dbTestsEnabled, testDatabaseUrl } from "./ledger/test-ledger-db.js";
