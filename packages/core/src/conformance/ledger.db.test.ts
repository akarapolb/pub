import { randomUUID } from "node:crypto";
import { tierBySlug } from "../index.js";
import { createLedgerBilling } from "../ledger-adapter.js";
import { openAccount } from "../ledger/ledger.js";
import { connectLedgerTestDb, dbTestsEnabled, disconnectLedgerTestDb } from "../ledger/test-ledger-db.js";
import { describeBillingConformance, type BillingHarness } from "./suite.js";

const PRODUCT = "conformance";

/**
 * The suite against the ledger behind the port, on a real Postgres. The ledger renews by the clock, so the
 * harness carries one the suite moves: history is recorded at the date the suite names, and reads happen at
 * the clock. Skipped unless TEST_DATABASE_URL names a database ending in `_test`.
 */
describeBillingConformance("ledger adapter", {
  skip: !dbTestsEnabled,
  async setup(): Promise<BillingHarness> {
    const db = await connectLedgerTestDb();
    let clock: Date | null = null;
    const { port, jobs } = createLedgerBilling({ db, product: PRODUCT, now: () => clock ?? new Date() });

    /** Runs `fn` with the clock at `at`, as a call made at that moment would be. */
    const at = async <T>(when: Date | undefined, fn: () => Promise<T>): Promise<T> => {
      const before = clock;
      if (when) clock = when;
      try {
        return await fn();
      } finally {
        clock = before;
      }
    };

    return {
      port,
      jobs,
      async signUp({ plan = "personal", startedAt = new Date(Date.now() - 3_600_000) } = {}) {
        const external_id = randomUUID();
        await openAccount(db, { product: PRODUCT, external_id, plan: { name: plan, credits: tierBySlug(plan)!.monthly_grant_credits, started_at: startedAt } });
        return external_id;
      },
      async unprovisioned() {
        return randomUUID();
      },
      spend: (id, credits, when) => at(when, () => port.recordUsage({ kind: "run", account_id: id, idempotency_key: randomUUID(), credits })),
      topUp: (id, credits, when) => at(when, () => port.grant({ account_id: id, credits, reason: "topup", idempotency_key: randomUUID() })),
      async corrupt(id, credits) {
        // A lost write: the first cycle's grant holds more than its entries say.
        await db`
          update ledger_grants set remaining = remaining + ${credits}
           where id = (select g.id from ledger_grants g join ledger_accounts a on a.id = g.account_id
                        where a.product = ${PRODUCT} and a.external_id = ${id} and g.source = 'plan' order by g.effective_at limit 1)`;
      },
      async usageEvents(id) {
        const rows = await db<Record<string, unknown>[]>`
          select u.meter, u.model, u.rate_card, u.price_source, u.credits, u.vendor_usd_micros, u.price_usd_micros, u.margin_usd_micros, u.quantities, u.dimensions
            from ledger_usage u join ledger_accounts a on a.id = u.account_id
           where a.product = ${PRODUCT} and a.external_id = ${id}
           order by u.created_at, u.id`;
        return rows.map((r) => ({
          meter: r.meter as string, model: r.model as string | null, rate_card: r.rate_card as string | null, price_source: r.price_source as string,
          credits: Number(r.credits), vendor_usd_micros: Number(r.vendor_usd_micros), price_usd_micros: Number(r.price_usd_micros),
          margin_usd_micros: Number(r.margin_usd_micros), quantities: r.quantities as Record<string, number>, dimensions: r.dimensions as Record<string, string>,
        }));
      },
      setNow(when) {
        clock = when;
      },
      async cleanup() {
        // TRUNCATE does not fire the append-only trigger, and every test makes accounts of its own.
        await db.unsafe("truncate ledger_usage, ledger_entries, ledger_operations, ledger_grants, ledger_accounts");
      },
    };
  },
  teardown: disconnectLedgerTestDb,
});
