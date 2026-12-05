import { randomUUID } from "node:crypto";

/**
 * Slots for calls in flight. A caller that takes a `concurrent_*` slot gets a lease to give it back with, and a lease that
 * is never given back is freed on its own after a while, so a caller that crashed does not hold a slot for ever.
 */
export class Leases {
  private readonly held = new Map<string, { product: string; free: () => void; timer: ReturnType<typeof setTimeout> }>();

  constructor(readonly defaultTtlMs: number) {}

  open(product: string, free: () => void, ttlMs: number = this.defaultTtlMs): { id: string; expires_at: Date } {
    const id = randomUUID();
    const timer = setTimeout(() => this.drop(id), ttlMs);
    timer.unref();
    this.held.set(id, { product, free, timer });
    return { id, expires_at: new Date(Date.now() + ttlMs) };
  }

  /** Gives back a lease of this product. One that is gone already, or is another product's, is not an error: the answer is the same. */
  release(product: string, id: string): boolean {
    const lease = this.held.get(id);
    if (!lease || lease.product !== product) return false;
    this.drop(id);
    return true;
  }

  private drop(id: string): void {
    const lease = this.held.get(id);
    if (!lease) return;
    clearTimeout(lease.timer);
    this.held.delete(id);
    lease.free();
  }

  get size(): number {
    return this.held.size;
  }

  /** Stops the timers. The slots are not given back: they live in this process, which is ending. */
  close(): void {
    for (const lease of this.held.values()) clearTimeout(lease.timer);
    this.held.clear();
  }
}
