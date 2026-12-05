import { afterEach, describe, expect, it, vi } from "vitest";
import { emitBillingEvent, onBillingEvent, type BillingEvent } from "./events.js";

const event: BillingEvent = { type: "balance.overdrawn", account_id: "t1", balance_before: 50, cost: 80 };

const unsubscribers: Array<() => void> = [];
const subscribe = (l: Parameters<typeof onBillingEvent>[0]) => {
  const off = onBillingEvent(l);
  unsubscribers.push(off);
  return off;
};

afterEach(() => {
  for (const off of unsubscribers.splice(0)) off();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("emitBillingEvent", () => {
  it("delivers to every listener in the order they subscribed, waiting for each", async () => {
    const order: string[] = [];
    subscribe(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      order.push("first");
    });
    subscribe(() => {
      order.push("second");
    });
    await emitBillingEvent(event);
    expect(order).toEqual(["first", "second"]);
  });

  it("hands each listener the event itself", async () => {
    const seen = vi.fn();
    subscribe(seen);
    await emitBillingEvent(event);
    expect(seen).toHaveBeenCalledWith(event);
  });

  it("carries on past a failing listener, and never rejects", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const after = vi.fn();
    subscribe(() => {
      throw new Error("audit store down");
    });
    subscribe(after);
    await expect(emitBillingEvent(event)).resolves.toBeUndefined();
    expect(after).toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining("balance.overdrawn"), "audit store down");
  });

  it("stops delivering to a listener once it unsubscribes", async () => {
    const seen = vi.fn();
    const off = subscribe(seen);
    off();
    await emitBillingEvent(event);
    expect(seen).not.toHaveBeenCalled();
  });

  it("warns once when nothing is listening outside tests, so a process that forgot to subscribe is noticed", async () => {
    vi.stubEnv("NODE_ENV", "production");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    await emitBillingEvent(event);
    await emitBillingEvent(event);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]![0]).toContain("had no listener");
  });
});
