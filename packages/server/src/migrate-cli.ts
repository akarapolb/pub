/** Brings the ledger's schema up to date and exits. For deployments that run with BILLING_AUTO_MIGRATE=false. */
import postgres from "postgres";
import { migrate } from "@pub/core/ledger";

const url = process.env.BILLING_DATABASE_URL;
if (!url) {
  console.error("BILLING_DATABASE_URL is required");
  process.exit(1);
}
const db = postgres(url, { max: 1, prepare: false, onnotice: () => {}, connect_timeout: 15 });
try {
  const r = await migrate(db);
  console.log(r.applied.length > 0 ? `applied schema version ${r.applied.join(", ")}; the ledger is at version ${r.current}` : `the ledger is already at version ${r.current}`);
} catch (e) {
  console.error(`migration failed: ${(e as Error).message}`);
  process.exitCode = 1;
} finally {
  await db.end({ timeout: 5 });
}
