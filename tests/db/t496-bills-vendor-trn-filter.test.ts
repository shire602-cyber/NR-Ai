/**
 * T-496: GET /bills?vendor_trn= matches the resolved supplier TRN (the bill's own, else its
 * vendor's, so a bill with no vendor_id or an unnamed spelling still matches) and never leaks
 * another company's bills.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const TRN = "100123456700003";

describe("T-496 bills list vendor_trn filter", () => {
  it("matches bill TRN or vendor TRN (trimmed), stays inside the company", async () => {
    const a = await h.createTenant();
    const b = await h.createSecondTenant();
    const [v] = await h.sql<{ id: string }>(
      `INSERT INTO vendors (company_id, name, trn) VALUES ($1, 'Registry Name', $2) RETURNING id`,
      [a.company.id, ` ${TRN} `]
    );
    const bill = (company: string, name: string, trn: string | null, vendorId: string | null) =>
      h.sql(
        `INSERT INTO vendor_bills (company_id, vendor_name, vendor_trn, vendor_id, bill_number,
                                   bill_date, total_amount, status)
         VALUES ($1, $2, $3, $4, $5, now(), 10, 'approved')`,
        [company, name, trn, vendorId, `N-${name}`]
      );
    await bill(a.company.id, "own-trn", TRN, null);
    await bill(a.company.id, "via-vendor", null, v.id);
    await bill(a.company.id, "blank-trn-via-vendor", "  ", v.id);
    await bill(a.company.id, "other-supplier", "100999999900003", null);
    await bill(a.company.id, "no-trn", null, null);
    await bill(b.company.id, "other-company", TRN, null);
    const res = await a.as.get(`/api/companies/${a.company.id}/bills?vendor_trn=${TRN}`);
    expect(res.status, res.text).toBe(200);
    expect(res.body.map((r: { vendor_name: string }) => r.vendor_name).sort()).toEqual([
      "blank-trn-via-vendor",
      "own-trn",
      "via-vendor",
    ]);
  });
});
