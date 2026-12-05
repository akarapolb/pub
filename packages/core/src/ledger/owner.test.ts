import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { RETIRED_SUFFIX, ownerOf } from "./ledger.js";

const moved = (external_id: string, at = "2026-11-23T04:05:06.789Z", id = randomUUID()) => `${external_id}#${at}#${id}`;

describe("ownerOf, the product's own id for an account row", () => {
  it("is the external id of an account that is in use, whatever it contains", () => {
    for (const id of ["abc", randomUUID(), "a#b", `x#2026-11-23T00:00:00.000Z#${randomUUID()}`, ""]) expect(ownerOf("acme", id)).toBe(id);
  });

  it("is the external id without what starting the account over added, for one that was", () => {
    const id = randomUUID();
    expect(ownerOf(`acme${RETIRED_SUFFIX}`, moved(id))).toBe(id);
    expect(ownerOf(`acme${RETIRED_SUFFIX}`, moved("abc"))).toBe("abc");
  });

  it("takes off only that, and never more, from an id that has a hash in it", () => {
    expect(ownerOf(`p${RETIRED_SUFFIX}`, moved("a#b"))).toBe("a#b");
    expect(ownerOf(`p${RETIRED_SUFFIX}`, moved("a#b#c"))).toBe("a#b#c");
  });

  it("leaves an id alone that does not end as a started-over one does, even in a retired product", () => {
    for (const id of ["abc", `abc#2026-11-23T00:00:00.000Z`, `abc#2026-11-23T00:00:00.000Z#not-a-uuid`, `${moved("abc")} `]) expect(ownerOf(`p${RETIRED_SUFFIX}`, id)).toBe(id);
  });

  it("reads back what the rebaseline writes, for ten thousand ids and times", () => {
    let seed = 3;
    const rnd = () => ((seed = (seed * 1_103_515_245 + 12_345) & 0x7fffffff) / 0x7fffffff);
    for (let i = 0; i < 10_000; i++) {
      const base = rnd() < 0.5 ? randomUUID() : Array.from({ length: 1 + Math.floor(rnd() * 20) }, () => "abcXYZ019-_.:#"[Math.floor(rnd() * 14)]).join("");
      const at = new Date(Date.UTC(2026, 0, 1) + Math.floor(rnd() * 400 * 86_400_000)).toISOString();
      expect(ownerOf(`product${RETIRED_SUFFIX}`, moved(base, at))).toBe(base);
    }
  });
});
