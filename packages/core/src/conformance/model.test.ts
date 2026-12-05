import { randomUUID } from "node:crypto";
import { tierBySlug } from "../index.js";
import { createModel } from "./model.js";
import { describeBillingConformance, type BillingHarness } from "./suite.js";

/** The suite against the in-memory reference: no database, so it runs everywhere. */
describeBillingConformance("in-memory reference", {
  async setup(): Promise<BillingHarness> {
    const m = createModel();
    return {
      port: m.port,
      jobs: m.jobs,
      async signUp({ plan = "personal", startedAt = new Date(Date.now() - 3_600_000) } = {}) {
        const id = randomUUID();
        m.open(id, tierBySlug(plan)!.slug, startedAt);
        return id;
      },
      async unprovisioned() {
        return randomUUID();
      },
      async spend(id, credits, at = new Date()) {
        m.usageAt(id, credits, at);
      },
      async topUp(id, credits, at = new Date()) {
        m.creditAt(id, credits, at);
      },
      async corrupt(id, credits) {
        m.skew(id, credits);
      },
      async usageEvents(id) {
        return m.eventsOf(id);
      },
      // It renews when the job runs, so the clock means nothing to it.
      setNow() {},
      async cleanup() {
        m.clear();
      },
    };
  },
});
