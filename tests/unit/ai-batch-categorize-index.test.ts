import { describe, expect, it } from "vitest";
import { labelBatchItems, mapBatchReplies } from "../../server/routes/ai/batch-categorize-map";

const items = ["coffee", "rent", "fuel", "dewa", "salary"];

describe("AI batch categorize index mapping (T-675)", () => {
  it("labels items 0-based, matching the prompt example index 0", () => {
    const text = labelBatchItems(["a", "b", "c"]);
    expect(text.split("\n")).toEqual(["0. a", "1. b", "2. c"]);
  });

  it("puts first, middle and last replies on the right items", () => {
    const out = mapBatchReplies(
      [
        { index: 0, category: "first" },
        { index: 2, category: "middle" },
        { index: 4, category: "last" },
      ],
      items
    );
    expect(out.map((o) => [o.item, o.classification.category])).toEqual([
      ["coffee", "first"],
      ["fuel", "middle"],
      ["salary", "last"],
    ]);
  });

  it("ignores out-of-range, negative, fractional and non-numeric indexes", () => {
    const out = mapBatchReplies(
      [
        { index: 5, category: "past end" },
        { index: -1, category: "negative" },
        { index: 1.5, category: "fraction" },
        { index: "2", category: "string" },
        { category: "missing" },
        { index: 1, category: "ok" },
      ],
      items
    );
    expect(out).toHaveLength(1);
    expect(out[0].item).toBe("rent");
  });

  it("keeps only the first reply for a duplicated index", () => {
    const out = mapBatchReplies(
      [
        { index: 3, category: "one" },
        { index: 3, category: "two" },
      ],
      items
    );
    expect(out).toHaveLength(1);
    expect(out[0].classification.category).toBe("one");
    expect(out[0].item).toBe("dewa");
  });
});
