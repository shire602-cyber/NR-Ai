import { describe, expect, it } from "vitest";
import { commsSendOutcome } from "../../client/src/pages/firm/commsSendOutcome";

describe("T-371 compose send outcome", () => {
  it("treats outbox-held and duplicate-held mail as queued, not logged-only", () => {
    expect(commsSendOutcome({ success: true, deliveryStatus: "sent" })).toBe("sent");
    expect(commsSendOutcome({ success: false, deliveryStatus: "queued" })).toBe("queued");
    expect(commsSendOutcome({ success: false, deliveryStatus: "queued", duplicate: true })).toBe(
      "queued"
    );
    expect(commsSendOutcome({ success: false, deliveryStatus: "failed" })).toBe("logged");
    expect(commsSendOutcome({ success: false })).toBe("logged");
  });
});
