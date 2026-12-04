import { describe, expect, it } from "vitest";
import { allocateCreditByCost } from "../../server/services/fixed-assets";

/** T-454: largest-remainder split of a debit-note credit across a bill's assets. */
const sum = (m: Map<string, number>) => [...m.values()].reduce((s, v) => s + v, 0);

describe("T-454 allocateCreditByCost", () => {
  it("4 equal assets and a 2 fils credit: parts sum to 2, none negative", () => {
    const m = allocateCreditByCost(
      2,
      ["d", "a", "c", "b"].map((id) => ({ id, costFils: 10000 }))
    );
    expect(sum(m)).toBe(2);
    expect([...m.values()].every((v) => v >= 0)).toBe(true);
    // Ties break by asset id.
    expect(m.get("a")).toBe(1);
    expect(m.get("b")).toBe(1);
    expect(m.get("c")).toBe(0);
    expect(m.get("d")).toBe(0);
  });

  it("3 equal assets and a 1 fil credit", () => {
    const m = allocateCreditByCost(
      1,
      ["x", "y", "z"].map((id) => ({ id, costFils: 500 }))
    );
    expect(sum(m)).toBe(1);
    expect(m.get("x")).toBe(1);
  });

  it("unequal costs split pro rata and sum exactly", () => {
    const m = allocateCreditByCost(1001, [
      { id: "a", costFils: 100000 },
      { id: "b", costFils: 300000 },
      { id: "c", costFils: 77777 },
    ]);
    expect(sum(m)).toBe(1001);
  });

  it("zero-cost assets give the whole credit to the last by id", () => {
    const m = allocateCreditByCost(5, [
      { id: "a", costFils: 0 },
      { id: "b", costFils: 0 },
    ]);
    expect(m.get("a")).toBe(0);
    expect(m.get("b")).toBe(5);
  });
});
