import type { Log } from "./log.js";

export interface JobsHandle {
  stop(): void;
}

/**
 * Runs the scheduled work on timers. A run that has not finished when the next is due is skipped, not stacked, and a
 * failure is logged and does not stop the timer. Several servers can run this at once: renewing is safe to repeat, and
 * reconciling only reads.
 */
export function startJobs(opts: {
  run: { renew(): Promise<unknown>; reconcile(): Promise<unknown> };
  renewMs: number;
  reconcileMs: number;
  log: Log;
}): JobsHandle {
  const timers: Array<ReturnType<typeof setInterval>> = [];

  const every = (name: string, ms: number, work: () => Promise<unknown>): (() => Promise<void>) | null => {
    if (ms <= 0) return null;
    let running = false;
    const tick = async () => {
      if (running) return;
      running = true;
      try {
        opts.log({ level: "info", msg: `${name} job`, result: await work() });
      } catch (e) {
        opts.log({ level: "error", msg: `${name} job failed`, error: (e as Error).message });
      } finally {
        running = false;
      }
    };
    const timer = setInterval(tick, ms);
    timer.unref();
    timers.push(timer);
    return tick;
  };

  const renew = every("renew", opts.renewMs, opts.run.renew);
  every("reconcile", opts.reconcileMs, opts.run.reconcile);
  // Once soon after start, so a server that was down across a boundary does not wait a whole interval to renew.
  if (renew) setTimeout(renew, 5_000).unref();

  return { stop: () => timers.forEach((t) => clearInterval(t)) };
}
