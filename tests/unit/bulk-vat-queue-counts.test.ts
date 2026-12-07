import { describe, expect, it } from "vitest";
import { countReadyToFile } from "../../client/src/pages/firm/bulkVatQueueCounts";

describe("T-684 VAT queue ready-to-file count", () => {
  it("counts only ready returns, not submitted or filed ones", () => {
    const queue = [
      { status: "ready" },
      { status: "ready" },
      { status: "submitted" },
      { status: "filed" },
      { status: "draft" },
      { status: "pending_review" },
      { status: "none" },
    ];
    expect(countReadyToFile(queue)).toBe(2);
  });

  it("is zero when everything is already submitted or filed", () => {
    expect(countReadyToFile([{ status: "submitted" }, { status: "filed" }])).toBe(0);
    expect(countReadyToFile([])).toBe(0);
  });
});
