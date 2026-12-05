import { serve } from "@hono/node-server";
import postgres from "postgres";
import { setModelPriceCatalog } from "@pub/core";
import { migrate } from "@pub/core/ledger";
import { createApp } from "./app.js";
import { ConfigError, loadConfig } from "./config.js";
import { startJobs } from "./jobs.js";
import { defaultLog as log } from "./log.js";

/** Whatever has been started so far, in the order it was started. Stopping undoes it backwards. */
const started: Array<() => Promise<void> | void> = [];
let stopping = false;
/** Whether requests are being served. Until then nothing is worth waiting for, and a stop closes the database at once. */
let serving = false;

async function stop(signal: string): Promise<void> {
  if (stopping) return;
  stopping = true;
  log({ level: "info", msg: "stopping", signal });
  for (const close of started.reverse()) {
    try {
      await close();
    } catch (e) {
      log({ level: "error", msg: "could not stop cleanly", error: (e as Error).message });
    }
  }
  process.exit(0);
}

// First thing, before the database or the port: as the only process in a container, a signal with no handler is ignored, and a
// stop that arrives while the server is still starting would wait for the container runtime to kill it.
process.on("SIGTERM", () => void stop("SIGTERM"));
process.on("SIGINT", () => void stop("SIGINT"));

async function main(): Promise<void> {
  const config = loadConfig();
  if (config.prices) setModelPriceCatalog(config.prices);

  const db = postgres(config.databaseUrl, { max: config.dbPoolMax, prepare: false, onnotice: () => {}, idle_timeout: 30, connect_timeout: 15 });
  started.push(() => db.end({ timeout: serving ? 10 : 0 }));
  if (config.autoMigrate) {
    const r = await migrate(db);
    log({ level: "info", msg: "ledger schema", applied: r.applied, current: r.current });
  }

  const served = createApp({ db, credentials: { keys: config.keys, adminKeyHash: config.adminKeyHash }, plans: config.plans, leaseTtlMs: config.leaseTtlMs, maxBodyBytes: config.maxBodyBytes, log });
  started.push(() => served.close());

  const jobs = startJobs({
    run: { renew: () => served.jobs.renewGrants(), reconcile: () => served.jobs.reconcile() },
    renewMs: config.renewIntervalMs,
    reconcileMs: config.reconcileIntervalMs,
    log,
  });
  started.push(() => jobs.stop());

  serving = true;
  const server = serve({ fetch: served.app.fetch, port: config.port, hostname: config.host }, (info) => {
    log({ level: "info", msg: "listening", host: info.address, port: info.port, products: [...new Set(config.keys.values())], plans: config.plans.plans.map((p) => p.slug) });
  });
  // Stops taking connections first, lets the requests in flight finish, and does not wait for ever for a connection that is idle.
  started.push(
    () =>
      new Promise<void>((resolve) => {
        const giveUp = setTimeout(resolve, 10_000);
        server.close(() => {
          clearTimeout(giveUp);
          resolve();
        });
        (server as { closeIdleConnections?: () => void }).closeIdleConnections?.();
      }),
  );
}

main().catch((e: unknown) => {
  // A start that fails because it was told to stop is not a failure to start.
  if (stopping) return;
  if (e instanceof ConfigError) console.error(e.message);
  else log({ level: "error", msg: "could not start", error: (e as Error).message });
  process.exit(1);
});
