import { describe, expect, it } from "vitest";
// @ts-expect-error plain .mjs module without types
import { measureWithRemeasure } from "../../scripts/perf-budget-decision.mjs";

function run(sequence: Record<string, number[]>, remeasure = true) {
  const calls: string[] = [];
  const queues: Record<string, number[]> = Object.fromEntries(
    Object.entries(sequence).map(([k, v]) => [k, [...v]])
  );
  return measureWithRemeasure({
    endpoints: Object.keys(sequence),
    budgetFor: () => 100,
    remeasure,
    measure: async (ep: string) => {
      calls.push(ep);
      return queues[ep].shift()!;
    },
  }).then((out: any) => ({ ...out, calls }));
}

describe("perf budget decision", () => {
  it("passes when an over-budget endpoint is under budget on re-measure", async () => {
    const out = await run({ a: [150, 90] });
    expect(out.failed).toEqual([]);
    expect(out.rows[0]).toMatchObject({ first: 150, second: 90, ok: true });
    expect(out.results.a).toBe(90);
  });

  it("fails when an endpoint is over budget twice", async () => {
    const out = await run({ a: [150, 120] });
    expect(out.failed).toEqual(["a"]);
    expect(out.rows[0]).toMatchObject({ first: 150, second: 120, ok: false });
  });

  it("does not re-measure endpoints under budget the first time", async () => {
    const out = await run({ a: [80], b: [150, 95] });
    expect(out.calls).toEqual(["a", "b", "b"]);
    expect(out.rows[0].second).toBeNull();
    expect(out.failed).toEqual([]);
  });

  it("does not re-measure when remeasure is off (--update)", async () => {
    const out = await run({ a: [150] }, false);
    expect(out.calls).toEqual(["a"]);
    expect(out.results.a).toBe(150);
  });
});
