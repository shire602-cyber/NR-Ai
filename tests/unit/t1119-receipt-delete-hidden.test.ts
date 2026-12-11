import { describe, expect, it } from "vitest";
import { canDeleteReceipt } from "../../client/src/lib/receipt-retention";
import { assertRetentionExpired } from "../../server/services/retention.service";

const yearsAgo = (n: number, extraDays = 0) => {
  const d = new Date();
  d.setFullYear(d.getFullYear() - n);
  d.setDate(d.getDate() - extraDays);
  return d.toISOString();
};

describe("[T-1119] receipt Delete is shown only when the server would allow it", () => {
  it("hides Delete for a recent unposted receipt and for any posted receipt", () => {
    expect(canDeleteReceipt({ posted: false, createdAt: yearsAgo(0) })).toBe(false);
    expect(canDeleteReceipt({ posted: false, createdAt: yearsAgo(4) })).toBe(false);
    expect(canDeleteReceipt({ posted: true, createdAt: yearsAgo(9) })).toBe(false);
  });
  it("shows Delete for an unposted receipt past its 5-year retention", () => {
    expect(canDeleteReceipt({ posted: false, createdAt: yearsAgo(5, 1) })).toBe(true);
  });
  it("agrees with the server retention rule", () => {
    for (const createdAt of [yearsAgo(1), yearsAgo(5, 2)]) {
      let refused = false;
      try {
        assertRetentionExpired({ createdAt }, "Receipt");
      } catch {
        refused = true;
      }
      expect(canDeleteReceipt({ posted: false, createdAt })).toBe(!refused);
    }
  });
});
