/**
 * Where the plan's limits on calls are counted. In memory each process counts alone. In Redis every process using the
 * same Redis shares one count; wrap it in `withFallback` so that a Redis that cannot be reached never refuses a call.
 */
import { randomUUID } from "node:crypto";

export interface RateTake {
  /** One count: an account and a dimension. */
  key: string;
  /** A `window` counts the uses of the last minute; a `slot` is held until it is released. */
  kind: "window" | "slot";
  limit: number;
  weight: number;
}

/** `load` is what was already counted when it refused. A refused use is not counted. */
export type RateTaken = { allowed: true; release: () => void } | { allowed: false; load: number };

export interface RateStore {
  take(request: RateTake): Promise<RateTaken>;
}

/** The two Redis commands used here. An ioredis client has them, and so can any other client of the same shape. */
export interface RedisClient {
  eval(script: string, numKeys: number, ...args: Array<string | number>): Promise<unknown>;
  zrem(key: string, member: string): Promise<unknown>;
}

const WINDOW_MS = 60_000;
const nothingToRelease = () => {};

export function memoryRateStore(): RateStore {
  const counts = new Map<string, Array<{ at: number; weight: number }>>();
  return {
    async take({ key, kind, limit, weight }) {
      const now = Date.now();
      const live = (counts.get(key) ?? []).filter((use) => kind === "slot" || use.at > now - WINDOW_MS);
      counts.set(key, live);
      const load = live.reduce((total, use) => total + use.weight, 0);
      if (load + weight > limit) return { allowed: false, load };
      const mine = { at: now, weight };
      live.push(mine);
      if (kind === "window") return { allowed: true, release: nothingToRelease };
      // Removed by identity, so releasing twice frees one slot.
      return { allowed: true, release: () => void counts.set(key, (counts.get(key) ?? []).filter((use) => use !== mine)) };
    },
  };
}

// A count is a sorted set of "<id>|<weight>". Counting and adding in one script is what stops two processes both
// taking the last place. Scores up to ARGV[1] are dropped first: uses that left the window, or leases that ran out.
const TAKE = `
redis.call("zremrangebyscore", KEYS[1], "-inf", ARGV[1])
local load = 0
for _, member in ipairs(redis.call("zrange", KEYS[1], 0, -1)) do
  load = load + tonumber(string.sub(member, string.find(member, "|", 1, true) + 1))
end
if load + tonumber(ARGV[2]) > tonumber(ARGV[3]) then return { 0, tostring(load) } end
redis.call("zadd", KEYS[1], ARGV[4], ARGV[5])
redis.call("pexpire", KEYS[1], ARGV[6])
return { 1, tostring(load) }`;

const RENEW = `
redis.call("zadd", KEYS[1], ARGV[1], ARGV[2])
return redis.call("pexpire", KEYS[1], ARGV[3])`;

/**
 * A window's score is when the use was made; a slot's is when its lease runs out. The holder pushes the lease out
 * while it lives, so a process that dies gives its slots back within `leaseMs`.
 */
export function redisRateStore(redis: RedisClient, opts: { leaseMs?: number } = {}): RateStore {
  const leaseMs = opts.leaseMs ?? 60_000;
  return {
    async take({ key, kind, limit, weight }) {
      const now = Date.now();
      const member = `${randomUUID()}|${weight}`;
      const [dropUpTo, score, ttl] = kind === "window" ? [now - WINDOW_MS, now, WINDOW_MS] : [now, now + leaseMs, leaseMs];
      const [ok, load] = (await redis.eval(TAKE, 1, key, dropUpTo, weight, limit, score, member, ttl)) as [number, string];
      if (!ok) return { allowed: false, load: Number(load) };
      if (kind === "window") return { allowed: true, release: nothingToRelease };

      const renew = setInterval(() => {
        void redis.eval(RENEW, 1, key, Date.now() + leaseMs, member, leaseMs).catch(() => {});
      }, Math.floor(leaseMs / 3));
      renew.unref();
      let released = false;
      return {
        allowed: true,
        release: () => {
          if (released) return;
          released = true;
          clearInterval(renew);
          // If this is lost, the lease runs out by itself.
          void redis.zrem(key, member).catch(() => {});
        },
      };
    },
  };
}

function within<T>(promise: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no answer in ${ms} ms`)), ms);
    promise.then(resolve, reject).finally(() => clearTimeout(timer));
  });
}

/**
 * `primary`, with `fallback` taking over when it errors or is slow to answer, and for `pauseMs` after, so a Redis that
 * is down delays one request now and then instead of every one. A limit never refuses because the store is away.
 */
export function withFallback(
  primary: RateStore,
  fallback: RateStore,
  opts: { timeoutMs?: number; pauseMs?: number; log?: (message: string) => void } = {},
): RateStore {
  const { timeoutMs = 500, pauseMs = 5_000, log = (message: string) => console.warn(message) } = opts;
  let pausedUntil = 0;
  let away = false;
  return {
    async take(request) {
      if (Date.now() < pausedUntil) return fallback.take(request);
      const attempt = primary.take(request);
      try {
        const answer = await within(attempt, timeoutMs);
        if (away) log("[rate-limit] shared counting is back");
        away = false;
        return answer;
      } catch (e) {
        // A slot granted after we gave up has nobody to release it.
        void attempt.then((late) => (late.allowed ? late.release() : undefined)).catch(() => {});
        pausedUntil = Date.now() + pauseMs;
        if (!away) log(`[rate-limit] shared counting is unavailable, counting in this process: ${(e as Error).message}`);
        away = true;
        return fallback.take(request);
      }
    },
  };
}
