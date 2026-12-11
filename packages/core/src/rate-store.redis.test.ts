/** The shared count against a real Redis. Skipped unless TEST_REDIS_URL is set; every test uses keys of its own. */
import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { redisRateStore, type RateStore } from "./rate-store.js";

const URL = process.env.TEST_REDIS_URL;

describe.skipIf(!URL)("counting in Redis", () => {
  const connections: Redis[] = [];
  const held: Array<() => void> = [];

  /** One process of the host: its own connection and its own store over it. */
  const replica = (opts?: { leaseMs?: number }) => {
    const redis = new Redis(URL!, { maxRetriesPerRequest: 1 });
    redis.on("error", () => {});
    connections.push(redis);
    return { redis, store: redisRateStore(redis, opts) };
  };
  const key = () => `rate-test:${randomUUID()}`;
  const use = (k: string, limit: number, weight = 1) => ({ key: k, kind: "window" as const, limit, weight });
  const slot = (k: string, limit: number) => ({ key: k, kind: "slot" as const, limit, weight: 1 });
  const taken = async (store: RateStore, request: Parameters<RateStore["take"]>[0]) => {
    const r = await store.take(request);
    if (!r.allowed) throw new Error(`refused at ${r.load}`);
    held.push(r.release);
    return r.release;
  };
  const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  afterEach(() => {
    vi.useRealTimers();
    held.splice(0).forEach((release) => release());
  });
  afterAll(async () => {
    await wait(50);
    connections.forEach((c) => c.disconnect());
  });

  it("keeps one rolling window for every replica", async () => {
    const [a, b, k] = [replica(), replica(), key()];
    await taken(a.store, use(k, 3));
    await taken(b.store, use(k, 3));
    await taken(a.store, use(k, 3));
    expect(await a.store.take(use(k, 3))).toEqual({ allowed: false, load: 3 });
    expect(await b.store.take(use(k, 3))).toEqual({ allowed: false, load: 3 });
  });

  it("forgets what is a minute old", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const [a, k] = [replica(), key()];
    await taken(a.store, use(k, 1));
    vi.setSystemTime(Date.now() + 59_999);
    expect((await a.store.take(use(k, 1))).allowed).toBe(false);
    vi.setSystemTime(Date.now() + 1);
    expect((await a.store.take(use(k, 1))).allowed).toBe(true);
  });

  it("adds weights up, fractions of a dollar included, and does not count a refused one", async () => {
    const [a, b, k] = [replica(), replica(), key()];
    await taken(a.store, use(k, 1, 0.5));
    await taken(b.store, use(k, 1, 0.25));
    expect(await a.store.take(use(k, 1, 0.5))).toEqual({ allowed: false, load: 0.75 });
    expect((await b.store.take(use(k, 1, 0.25))).allowed).toBe(true);
  });

  it("shares the slots in flight, and a release on one replica frees one for another", async () => {
    const [a, b, k] = [replica(), replica(), key()];
    const first = await taken(a.store, slot(k, 2));
    await taken(a.store, slot(k, 2));
    expect(await b.store.take(slot(k, 2))).toEqual({ allowed: false, load: 2 });
    first();
    first();
    await vi.waitFor(async () => expect(await a.redis.zcard(k)).toBe(1));
    await taken(b.store, slot(k, 2));
    expect((await b.store.take(slot(k, 2))).allowed).toBe(false);
  });

  it("keeps a slot past the length of its lease while its holder lives", async () => {
    const [a, b, k] = [replica({ leaseMs: 300 }), replica({ leaseMs: 300 }), key()];
    await taken(a.store, slot(k, 1));
    await wait(900);
    expect((await b.store.take(slot(k, 1))).allowed).toBe(false);
  });

  it("lets the slot of a replica that died run out", async () => {
    const [a, b, k] = [replica({ leaseMs: 300 }), replica({ leaseMs: 300 }), key()];
    await taken(a.store, slot(k, 1));
    a.redis.disconnect();
    await wait(500);
    expect((await b.store.take(slot(k, 1))).allowed).toBe(true);
  });

  it("frees a dead replica's slot while a live one keeps the same count going", async () => {
    const [a, b, k] = [replica({ leaseMs: 300 }), replica({ leaseMs: 300 }), key()];
    await taken(a.store, slot(k, 2));
    await taken(b.store, slot(k, 2));
    a.redis.disconnect();
    await wait(600);
    await taken(b.store, slot(k, 2));
    expect(await b.store.take(slot(k, 2))).toEqual({ allowed: false, load: 2 });
  });

  it("lets its keys expire, so nothing piles up", async () => {
    const [a, windowKey, slotKey] = [replica(), key(), key()];
    await taken(a.store, use(windowKey, 5));
    await taken(a.store, slot(slotKey, 5));
    for (const k of [windowKey, slotKey]) {
      const ttl = await a.redis.pttl(k);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60_000);
    }
  });
});
