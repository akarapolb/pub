import { describe, expect, it } from "vitest";
import { InvalidInput } from "./ledger.js";
import { openingBooks, type OpeningBooks, type OpeningStatement } from "./import.js";

const DAY = 24 * 60 * 60 * 1000;
const NOW = new Date("2026-06-15T12:00:00Z");
const START = new Date(NOW.getTime() - 10 * DAY);

const statement = (o: Partial<OpeningStatement>): OpeningStatement => ({
  product: "p", external_id: "t", plan: "personal", plan_grant: 100, cycle_start: START, balance: 100, adjustments: 0, used: 0, now: NOW, ...o,
});

/** What a wallet view would show as this cycle's adjustments: credits added outside the plan, less credits taken back. */
function viewedAdjustments(b: OpeningBooks, start: Date): number {
  const planLot = b.plan ? b.plan.entries.filter((e) => e.kind === "adjustment") : [];
  const boughtLot = b.bought ? b.bought.entries.filter((e) => e.kind === "adjustment" || e.kind === "grant") : [];
  const debtLot = b.debt ? b.debt.entries.filter((e) => e.kind === "adjustment") : [];
  return [...planLot, ...boughtLot, ...debtLot].filter((e) => e.at >= start).reduce((total, e) => total + e.delta, 0);
}

const usageBooked = (b: OpeningBooks): number =>
  [...(b.plan?.entries ?? []), ...(b.bought?.entries ?? []), ...(b.debt?.entries ?? [])].filter((e) => e.kind === "usage").reduce((total, e) => total - e.delta, 0);

describe("opening books", () => {
  describe("what a balance becomes", () => {
    it("is the plan grant alone when nothing was bought", () => {
      const b = openingBooks(statement({ balance: 70, used: 30 }));
      expect(b.plan).toMatchObject({ amount: 100, remaining: 70 });
      expect(b.bought).toBeNull();
      expect(b.debt).toBeNull();
      expect(b.net).toBe(70);
    });

    it("spends the plan grant first: what is left of the grant ends at the boundary and the rest was bought", () => {
      // Grant 100, 50 carried in, 30 bought this cycle, 70 spent: 30 of the grant is left and 80 was bought.
      const b = openingBooks(statement({ balance: 110, adjustments: 30, used: 70 }));
      expect(b.plan?.remaining).toBe(30);
      expect(b.bought?.remaining).toBe(80);
      expect(b.carried_in).toBe(50);
    });

    it("counts more usage than the grant against what was bought", () => {
      // Grant 100, 50 carried in, 30 bought, 170 spent: the grant is gone and 10 of what was bought is left.
      const b = openingBooks(statement({ balance: 10, adjustments: 30, used: 170 }));
      expect(b.plan?.remaining).toBe(0);
      expect(b.bought?.remaining).toBe(10);
      expect(b.carried_in).toBe(50);
      expect(usageBooked(b)).toBe(170);
    });

    it("takes credits back off what was bought before the plan grant", () => {
      // Grant 100, 200 carried in, 50 taken back, 30 spent: the grant has 70 left and 150 of what was bought.
      const b = openingBooks(statement({ balance: 220, adjustments: -50, used: 30 }));
      expect(b.plan?.remaining).toBe(70);
      expect(b.bought?.remaining).toBe(150);
      expect(b.carried_in).toBe(200);
    });

    it("takes credits back off the plan grant once nothing bought is left", () => {
      const b = openingBooks(statement({ balance: 70, adjustments: -30 }));
      expect(b.plan?.remaining).toBe(70);
      expect(b.bought).toBeNull();
      expect(viewedAdjustments(b, START)).toBe(-30);
    });

    it("does not let a refunded pack carry", () => {
      // Grant 100, 60 bought and refunded, nothing spent: a net of nothing, and nothing carries.
      const b = openingBooks(statement({ balance: 100, adjustments: 0, used: 0 }));
      expect(b.bought).toBeNull();
      expect(b.plan?.remaining).toBe(100);
    });

    it("is a debt when the balance is negative, with usage past the grant as the cause", () => {
      const b = openingBooks(statement({ balance: -30, used: 130 }));
      expect(b.plan?.remaining).toBe(0);
      expect(b.bought).toBeNull();
      expect(b.debt).toMatchObject({ amount: 30, entries: [{ kind: "usage", delta: -30 }] });
      expect(usageBooked(b)).toBe(130);
    });

    it("books a debt that credits taken back caused as an adjustment, without inventing credits that were held", () => {
      const b = openingBooks(statement({ balance: -200, adjustments: -300, used: 0 }));
      expect(b.carried_in).toBe(0);
      expect(b.bought).toBeNull();
      expect(b.debt?.entries).toEqual([{ kind: "adjustment", delta: -200, at: START }]);
      expect(viewedAdjustments(b, START)).toBe(-300);
    });

    it("books what the balance is short of as usage, and does not credit it to what was bought", () => {
      // The books imply 280 (grant 100 + 200 bought - 20 used) and the balance says 250.
      const b = openingBooks(statement({ balance: 250, adjustments: 200, used: 20 }));
      expect(b.plan?.remaining).toBe(80);
      expect(b.bought?.remaining).toBe(170);
      expect(usageBooked(b)).toBe(50);
      expect(viewedAdjustments(b, START)).toBe(200);
    });

    it("keeps a balance that is above what the books imply as credits held from before the cycle", () => {
      const b = openingBooks(statement({ balance: 500, used: 10 }));
      expect(b.plan?.remaining).toBe(90);
      expect(b.bought?.remaining).toBe(410);
      expect(b.carried_in).toBe(410);
      expect(viewedAdjustments(b, START)).toBe(0);
    });

    it("has no plan grant for an account whose plan grants nothing", () => {
      const b = openingBooks(statement({ plan_grant: 0, balance: 40, used: 5, adjustments: 0 }));
      expect(b.plan).toBeNull();
      expect(b.bought?.remaining).toBe(40);
    });

    it("books an account on an unlimited plan as nothing at all", () => {
      const b = openingBooks(statement({ plan_grant: 0, balance: 0, used: 0, adjustments: 0 }));
      expect(b).toMatchObject({ plan: null, bought: null, debt: null, net: 0 });
    });

    it("dates what was carried in before the cycle, so it is not this cycle's adjustment", () => {
      const b = openingBooks(statement({ balance: 300, adjustments: 20 }));
      const carried = b.bought?.entries.find((e) => e.kind === "grant" && e.at < START);
      expect(carried?.delta).toBe(b.carried_in);
      expect(viewedAdjustments(b, START)).toBe(20);
    });

    it("lets the plan grant expire a cycle after it began", () => {
      const b = openingBooks(statement({}));
      expect(b.plan?.effective_at).toEqual(START);
      expect(b.plan?.expires_at).toEqual(new Date(START.getTime() + 30 * DAY));
      expect(b.plan?.period_start).toEqual(START);
    });
  });

  describe("what it refuses", () => {
    it("rejects a figure that is not a whole number", () => {
      for (const o of [{ balance: 1.5 }, { plan_grant: 99.5 }, { used: 0.5 }, { adjustments: 2.25 }, { balance: Number.NaN }, { used: Infinity }]) {
        expect(() => openingBooks(statement(o)), JSON.stringify(o)).toThrow(InvalidInput);
      }
    });

    it("rejects a negative grant or usage, a cycle that begins after the statement, and names that are empty", () => {
      for (const o of [{ plan_grant: -1 }, { used: -1 }, { cycle_start: new Date(NOW.getTime() + 1) }, { plan: "" }, { product: "" }, { external_id: "" }, { cycle_start: new Date("nope") }]) {
        expect(() => openingBooks(statement(o)), JSON.stringify(o)).toThrow(InvalidInput);
      }
    });
  });

  describe("for every statement", () => {
    /** A small deterministic generator, so a failure can be reproduced. */
    function rng(seed: number) {
      let a = seed;
      return () => {
        a = (a + 0x6d2b79f5) | 0;
        let t = Math.imul(a ^ (a >>> 15), 1 | a);
        t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
      };
    }
    const pick = (r: () => number, max: number) => Math.floor(r() * (max + 1));

    it("adds up to the balance, with every lot's entries adding up to what it holds, whatever the figures", () => {
      const r = rng(11);
      for (let i = 0; i < 20_000; i++) {
        const s = statement({
          plan_grant: r() < 0.1 ? 0 : pick(r, 2000),
          balance: pick(r, 4000) - 1000,
          adjustments: pick(r, 1500) - 700,
          used: pick(r, 3000),
        });
        const b = openingBooks(s);
        expect(b.net, JSON.stringify(s)).toBe(s.balance);
        expect(b.plan?.remaining ?? 0, JSON.stringify(s)).toBe(Math.min(Math.max(s.balance, 0), Math.max(0, s.plan_grant - s.used)));
        expect(viewedAdjustments(b, START), JSON.stringify(s)).toBe(s.adjustments);
        expect((b.plan?.remaining ?? 0) + (b.bought?.remaining ?? 0) - (b.debt?.amount ?? 0), JSON.stringify(s)).toBe(s.balance);
      }
    });

    it("recovers what the old books carried in and the usage they counted, when they were consistent", () => {
      const r = rng(23);
      for (let i = 0; i < 20_000; i++) {
        const grant = 1 + pick(r, 2000);
        const carried = r() < 0.5 ? 0 : pick(r, 3000);
        const adjustments = r() < 0.4 ? 0 : pick(r, 2000) - 500;
        const used = pick(r, 4000);
        // What a wallet that kept its books would hold: grant + carried + adjustments - used.
        const s = statement({ plan_grant: grant, balance: grant + carried + adjustments - used, adjustments, used });
        const b = openingBooks(s);
        expect(usageBooked(b), JSON.stringify(s)).toBe(used);
        expect(viewedAdjustments(b, START), JSON.stringify(s)).toBe(adjustments);
        expect(b.carried_in, JSON.stringify(s)).toBe(carried);
      }
    });

    it("never books a credit the balance does not hold", () => {
      const r = rng(37);
      for (let i = 0; i < 20_000; i++) {
        const s = statement({ plan_grant: pick(r, 1000), balance: pick(r, 600) - 300, adjustments: pick(r, 400) - 200, used: pick(r, 1200) });
        const b = openingBooks(s);
        const held = (b.plan?.remaining ?? 0) + (b.bought?.remaining ?? 0);
        expect(held, JSON.stringify(s)).toBe(Math.max(0, s.balance));
        expect(b.debt?.amount ?? 0, JSON.stringify(s)).toBe(Math.max(0, -s.balance));
      }
    });
  });
});
