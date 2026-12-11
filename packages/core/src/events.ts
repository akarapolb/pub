/**
 * What billing reports to the host. Billing says what happened and the host decides what to do about it, so the code that
 * moves credits never reaches into the host's own systems. Events are delivered in the process that raised them.
 */
import type { RateDimension } from "./port.js";

export type BillingEvent =
  /** `upgrade_hint` is ready-made copy, the same words the refusal carries. */
  | { type: "balance.exhausted"; account_id: string; plan_slug: string; plan_label: string; used: number; effective_grant: number; base_grant: number; adjustments: number; estimate: number; overage: number; upgrade_hint: string }
  | { type: "balance.overdrawn"; account_id: string; balance_before: number; cost: number }
  | { type: "balance.drifted"; account_id: string; column: number | null; derived: number; delta: number; grant: number; adjustments: number; used: number }
  | { type: "rate.limited"; account_id: string; dimension: RateDimension; plan_label: string; limit: number; load: number; weight: number }
  /** A plan's cap refused one more of what it counts. `upgrade_hint` is the sentence the refusal ends with. */
  | { type: "quota.reached"; account_id: string; resource: string; plan_label: string; count: number; cap: number; upgrade_hint: string };

type Listener = (event: BillingEvent) => void | Promise<void>;

const listeners = new Set<Listener>();
let warnedNoListener = false;

/** Host side: hear about events. Returns the unsubscribe. */
export function onBillingEvent(listener: Listener): () => void {
  listeners.add(listener);
  return () => void listeners.delete(listener);
}

/** Billing side: report an event. Never rejects, so a listener failing can't fail the work that raised it. */
export async function emitBillingEvent(event: BillingEvent): Promise<void> {
  if (listeners.size === 0 && !warnedNoListener && !(typeof process !== "undefined" && process.env.NODE_ENV === "test")) {
    warnedNoListener = true;
    console.warn(`[billing] ${event.type} had no listener: a process that raises billing events must subscribe at boot`);
  }
  for (const listener of [...listeners]) {
    try {
      await listener(event);
    } catch (e) {
      console.warn(`[billing] a listener failed on ${event.type}:`, (e as Error).message);
    }
  }
}
