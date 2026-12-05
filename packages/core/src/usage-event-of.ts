/**
 * What a charge was, in the form the ledger keeps it: the one place where a host's description of a metered charge (the model,
 * what was counted, what the meter worked out) becomes a usage event. The ledger adapter makes the event of a charge as it
 * happens with it, and the meter replay makes the event of a charge that is made late, so the two cannot describe the same
 * charge differently.
 */
import { USAGE_LIMITS, tidyText, type UsageEventInput } from "./ledger/usage-event.js";
import type { UsageRecord } from "./port.js";

/** Whole micro-dollars from the meter's USD, to the nearest one. Anything that is not a sum of money is not one. */
export function toMicros(usd: unknown): number | null {
  if (typeof usd !== "number" || !Number.isFinite(usd) || usd < 0) return null;
  const micros = Math.round(usd * 1_000_000);
  return Number.isSafeInteger(micros) ? micros : null;
}

const KEY_NAME = /^[a-z][a-z0-9_]{0,31}$/;

/**
 * What a charge was, from what the host says about it. It keeps what the ledger will keep and drops the rest (a quantity
 * that is not a number, a dimension with no value, a `ref` that is too big, text that is too long is cut), and it never
 * throws: a charge that cannot be described is still a charge. Nothing is recorded when the host did not say what the meter
 * worked out, or said something that is not money, because an event with a guessed cost would be worse than none.
 */
export function usageEventOf(usage: UsageRecord): UsageEventInput | null {
  try {
    const d = usage.detail;
    if (typeof d !== "object" || d === null || typeof d.meter !== "object" || d.meter === null) return null;
    const vendor_usd_micros = toMicros(d.meter.vendor_usd);
    const price_usd_micros = toMicros(d.meter.cost_usd);
    const price_source = tidyText(d.meter.price_source, USAGE_LIMITS.price_source);
    if (vendor_usd_micros === null || price_usd_micros === null || price_source === null) return null;

    const quantities: Record<string, number> = {};
    for (const [k, v] of Object.entries(d.quantities ?? {})) {
      // `v >= 0 && v <= max` is false for NaN and for infinity, so those are left out with the negatives and the too large.
      if (KEY_NAME.test(k) && typeof v === "number" && v >= 0 && v <= Number.MAX_SAFE_INTEGER) quantities[k] = v;
    }
    const dimensions: Record<string, string> = {};
    for (const [k, v] of Object.entries(d.dimensions ?? {})) {
      const text = tidyText(v, USAGE_LIMITS.dimension_value);
      if (KEY_NAME.test(k) && text !== null) dimensions[k] = text;
    }
    let ref: Record<string, unknown> | null = null;
    if (usage.kind === "usage" && typeof usage.ref === "object" && usage.ref !== null && !Array.isArray(usage.ref)) {
      try {
        const json = JSON.stringify(usage.ref);
        const parsed: unknown = json !== undefined && Buffer.byteLength(json) <= USAGE_LIMITS.ref_bytes ? JSON.parse(json) : null;
        if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) ref = parsed as Record<string, unknown>;
      } catch {
        // Only the extra is lost: the cost it came with is kept.
        ref = null;
      }
    }
    const capped = <V>(map: Record<string, V>) => Object.fromEntries(Object.entries(map).slice(0, USAGE_LIMITS.keys));

    return {
      meter: usage.kind === "run" ? "run" : (tidyText(usage.meter_sku, USAGE_LIMITS.meter) ?? "unlabelled"),
      model: tidyText(d.model, USAGE_LIMITS.model),
      rate_card: tidyText(d.meter.rate_card, USAGE_LIMITS.rate_card),
      price_source,
      vendor_usd_micros,
      price_usd_micros,
      quantities: capped(quantities),
      dimensions: capped(dimensions),
      ref,
    };
  } catch {
    // Whatever the host handed over, a charge is still a charge: a description that cannot even be read is none.
    return null;
  }
}
