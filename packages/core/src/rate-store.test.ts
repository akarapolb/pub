import { afterEach, describe, expect, it, vi } from "vitest";
import { memoryRateStore, withFallback, type RateStore, type RateTaken } from "./rate-store.js";

const use = (limit: number, weight = 1, key = "k") => ({ key, kind: "window" as const, limit, weight });
const slot = (limit: number, key = "k") => ({ key, kind: "slot" as const, limit, weight: 1 });

const taken = async (store: RateStore, request: Parameters<RateStore["take"]>[0]) => {
  const r = await store.take(request);
  if (!r.allowed) throw new Error("expected to be allowed");
  return r.release;
};

afterEach(() => vi.useRealTimers());

describe("counting in memory", () => {
  it("allows up to the limit in a minute, then refuses with what is counted, and forgets a minute later", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = memoryRateStore();
    await taken(store, use(2));
    await taken(store, use(2));
    expect(await store.take(use(2))).toEqual({ allowed: false, load: 2 });
    vi.setSystemTime(Date.now() + 59_999);
    expect((await store.take(use(2))).allowed).toBe(false);
    vi.setSystemTime(Date.now() + 1);
    expect((await store.take(use(2))).allowed).toBe(true);
  });

  it("weighs each use, and does not count a refused one", async () => {
    const store = memoryRateStore();
    await taken(store, use(10, 9));
    expect(await store.take(use(10, 2))).toEqual({ allowed: false, load: 9 });
    expect((await store.take(use(10, 1))).allowed).toBe(true);
  });

  it("holds a slot until it is released, however long that takes, and frees it once", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const store = memoryRateStore();
    const first = await taken(store, slot(2));
    await taken(store, slot(2));
    vi.setSystemTime(Date.now() + 3_600_000);
    expect(await store.take(slot(2))).toEqual({ allowed: false, load: 2 });
    first();
    first();
    expect((await store.take(slot(2))).allowed).toBe(true);
    expect((await store.take(slot(2))).allowed).toBe(false);
  });

  it("counts each key on its own", async () => {
    const store = memoryRateStore();
    await taken(store, use(1, 1, "a"));
    expect((await store.take(use(1, 1, "b"))).allowed).toBe(true);
  });
});

describe("falling back", () => {
  const quiet = () => {};
  const failing = () => ({ take: vi.fn<RateStore["take"]>().mockRejectedValue(new Error("ECONNREFUSED")) });

  it("counts in the fallback when the first store errors, and leaves it alone for a while", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const primary = failing();
    const store = withFallback(primary, memoryRateStore(), { pauseMs: 5_000, log: quiet });
    await taken(store, use(1));
    expect(await store.take(use(1))).toEqual({ allowed: false, load: 1 });
    expect(primary.take).toHaveBeenCalledTimes(1);
    vi.setSystemTime(Date.now() + 5_000);
    await store.take(use(1));
    expect(primary.take).toHaveBeenCalledTimes(2);
  });

  it("does not wait for a store that does not answer, and gives back a slot it grants too late", async () => {
    let answer!: (r: RateTaken) => void;
    const late = vi.fn();
    const primary: RateStore = { take: () => new Promise<RateTaken>((resolve) => (answer = resolve)) };
    const store = withFallback(primary, memoryRateStore(), { timeoutMs: 20, log: quiet });
    expect((await store.take(slot(1))).allowed).toBe(true);
    answer({ allowed: true, release: late });
    await vi.waitFor(() => expect(late).toHaveBeenCalledTimes(1));
  });

  it("passes on the first store's answer while it works", async () => {
    const release = vi.fn();
    const primary: RateStore = { take: vi.fn().mockResolvedValueOnce({ allowed: true, release }).mockResolvedValueOnce({ allowed: false, load: 7 }) };
    const fallback = { take: vi.fn<RateStore["take"]>() };
    const store = withFallback(primary, fallback, { log: quiet });
    expect(await store.take(slot(1))).toEqual({ allowed: true, release });
    expect(await store.take(slot(1))).toEqual({ allowed: false, load: 7 });
    expect(fallback.take).not.toHaveBeenCalled();
  });

  it("says once that the store is gone and once that it is back, not on every call", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const take = vi.fn<RateStore["take"]>().mockRejectedValue(new Error("ECONNREFUSED"));
    const log = vi.fn();
    const store = withFallback({ take }, memoryRateStore(), { pauseMs: 1_000, log });
    await store.take(use(100));
    vi.setSystemTime(Date.now() + 1_000);
    await store.take(use(100));
    expect(log).toHaveBeenCalledTimes(1);
    expect(log.mock.calls[0]![0]).toContain("ECONNREFUSED");
    take.mockResolvedValue({ allowed: true, release: () => {} });
    vi.setSystemTime(Date.now() + 1_000);
    await store.take(use(100));
    await store.take(use(100));
    expect(log).toHaveBeenCalledTimes(2);
  });
});
