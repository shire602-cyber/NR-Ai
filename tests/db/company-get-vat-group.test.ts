import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import { uaeVatPeriodBounds } from "../../client/src/lib/uae-calendar";
import { assertAlignedPeriod, frequencyOf } from "../../server/tax/vat-periods";
import { format } from "date-fns";

const h = useHarness();

// NR group 2 (Feb / May / Aug / Nov) client name from the firm's VAT group list.
const GROUP_2_CLIENT = "Noble Gate General Trading";

describe("GET /api/companies/:id carries the effective VAT period start month", () => {
  it("returns the NR group month for a grouped firm client, and the stored month otherwise", async () => {
    const grouped = await h.createTenant({
      companyColumns: { vat_period_start_month: 1, vat_filing_frequency: "Quarterly" },
    });
    await h.sql(`UPDATE companies SET name = $2, company_type = 'client' WHERE id = $1`, [
      grouped.company.id,
      GROUP_2_CLIENT,
    ]);
    const plain = await h.createTenant({
      companyColumns: { vat_period_start_month: 5, vat_filing_frequency: "Quarterly" },
    });

    const g = await grouped.as.get(`/api/companies/${grouped.company.id}`);
    expect(g.status, g.text).toBe(200);
    expect(g.body.vatPeriodStartMonth).toBe(2);

    const p = await plain.as.get(`/api/companies/${plain.company.id}`);
    expect(p.status, p.text).toBe(200);
    expect(p.body.vatPeriodStartMonth).toBe(5);

    // The default period the client derives from each response is a period the server accepts.
    for (const body of [g.body, p.body]) {
      for (const day of ["2026-03-15", "2026-11-20", "2026-12-31", "2027-01-10"]) {
        const b = uaeVatPeriodBounds(body.vatPeriodStartMonth, body.vatFilingFrequency, day);
        expect(() =>
          assertAlignedPeriod({
            from: format(b.start, "yyyy-MM-dd"),
            to: format(b.end, "yyyy-MM-dd"),
            frequency: frequencyOf(body.vatFilingFrequency),
            startMonth: body.vatPeriodStartMonth,
          })
        ).not.toThrow();
      }
    }
  });
});
