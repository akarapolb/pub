import { afterEach, describe, expect, it, vi } from "vitest";
import { Leases } from "./leases.js";

afterEach(() => vi.useRealTimers());

describe("Leases", () => {
  it("gives a slot back once, however many times it is asked", () => {
    const leases = new Leases(60_000);
    const free = vi.fn();
    const { id } = leases.open("acme", free);
    expect(leases.size).toBe(1);
    expect(leases.release("acme", id)).toBe(true);
    expect(leases.release("acme", id)).toBe(false);
    expect(free).toHaveBeenCalledTimes(1);
    expect(leases.size).toBe(0);
  });

  it("does not let one product give back another's slot, and does not say it exists", () => {
    const leases = new Leases(60_000);
    const free = vi.fn();
    const { id } = leases.open("acme", free);
    expect(leases.release("other", id)).toBe(false);
    expect(free).not.toHaveBeenCalled();
    expect(leases.release("acme", id)).toBe(true);
  });

  it("gives back a slot nobody returned, when its time is up", () => {
    vi.useFakeTimers();
    const leases = new Leases(60_000);
    const free = vi.fn();
    const quick = vi.fn();
    leases.open("acme", free);
    leases.open("acme", quick, 1_000);
    vi.advanceTimersByTime(1_500);
    expect(quick).toHaveBeenCalledTimes(1);
    expect(free).not.toHaveBeenCalled();
    vi.advanceTimersByTime(60_000);
    expect(free).toHaveBeenCalledTimes(1);
    expect(leases.size).toBe(0);
  });

  it("reports when a lease ends", () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-03-01T00:00:00Z"));
    const { expires_at } = new Leases(60_000).open("acme", () => {}, 5_000);
    expect(expires_at.toISOString()).toBe("2026-03-01T00:00:05.000Z");
  });

  it("stops its timers on close and does not give the slots back", () => {
    vi.useFakeTimers();
    const leases = new Leases(1_000);
    const free = vi.fn();
    leases.open("acme", free);
    leases.close();
    vi.advanceTimersByTime(5_000);
    expect(free).not.toHaveBeenCalled();
    expect(leases.size).toBe(0);
  });
});
