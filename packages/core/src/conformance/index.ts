/**
 * The suite every implementation of the billing port has to pass, and a plain in-memory implementation worked out from the
 * contract. It needs `vitest`.
 */
export { describeBillingConformance, type BillingHarness, type Gap, type Implementation, type KeptEvent } from "./suite.js";
export { createModel } from "./model.js";
