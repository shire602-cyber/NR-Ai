import { describe, expect, it } from "vitest";
import { createCustomerDepositSchema } from "../../shared/validators/payments";

const base = {
  customerName: "Acme Trading LLC",
  date: "2026-01-15",
  amount: 10500,
  paymentAccountId: "11111111-1111-4111-8111-111111111111",
};
const parse = (extra: Record<string, unknown>) =>
  createCustomerDepositSchema.safeParse({ ...base, ...extra });

describe("T-526 customer deposit TRN", () => {
  it("rejects malformed TRNs", () => {
    expect(parse({ customerTrn: "12345" }).success).toBe(false);
    expect(parse({ customerTrn: "abc" }).success).toBe(false);
  });

  it("normalises a spaced TRN", () => {
    const r = parse({ customerTrn: "100 1234 5670 0003" });
    expect(r.success).toBe(true);
    if (r.success) expect(r.data.customerTrn).toBe("100123456700003");
  });

  it("accepts empty, null and absent", () => {
    const empty = parse({ customerTrn: "" });
    expect(empty.success).toBe(true);
    if (empty.success) expect(empty.data.customerTrn).toBeNull();
    const nul = parse({ customerTrn: null });
    expect(nul.success).toBe(true);
    if (nul.success) expect(nul.data.customerTrn).toBeNull();
    const absent = parse({});
    expect(absent.success).toBe(true);
    if (absent.success) expect(absent.data.customerTrn).toBeUndefined();
  });
});
