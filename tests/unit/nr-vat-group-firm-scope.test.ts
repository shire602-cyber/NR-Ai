import { describe, it, expect } from "vitest";
import {
  currentVatPeriodForCompany,
  resolveNrClientVatPeriodStartMonth,
  withNrClientVatGroup,
} from "../../server/services/firm-clients.service";

// T-664: the hard-coded VAT-group name table is NR's own. The flag is "the NR table may apply";
// a client it is not eligible for (another firm's, or one whose link was revoked) keeps its stored
// period start and gets no nrVatGroup override.
describe("NR VAT-group override is scoped to NR clients", () => {
  const NAME = "Shabelli"; // NR group_2 (period start month 2)

  it("NR's own client still gets the group month", () => {
    expect(resolveNrClientVatPeriodStartMonth(NAME, 1, "client", true)).toBe(2);
  });

  it("a client the table is not eligible for keeps its configured month", () => {
    expect(resolveNrClientVatPeriodStartMonth(NAME, 1, "client", false)).toBe(1);
    expect(resolveNrClientVatPeriodStartMonth(NAME, 7, "client", false)).toBe(7);
  });

  it("the company_type gate still applies when eligible", () => {
    expect(resolveNrClientVatPeriodStartMonth(NAME, 1, "customer", true)).toBe(1);
  });

  it("deadlines follow the configured month when not eligible", () => {
    const now = new Date("2026-03-10T00:00:00Z");
    const nr = currentVatPeriodForCompany(
      now,
      resolveNrClientVatPeriodStartMonth(NAME, 1, "client", true),
      "quarterly"
    );
    const other = currentVatPeriodForCompany(
      now,
      resolveNrClientVatPeriodStartMonth(NAME, 1, "client", false),
      "quarterly"
    );
    expect(nr.periodStart.getTime()).not.toBe(other.periodStart.getTime());
  });

  it("withNrClientVatGroup tags an eligible client and leaves another untouched", () => {
    const company = { name: NAME, companyType: "client", vatPeriodStartMonth: 1 };
    const nr = withNrClientVatGroup(company, true);
    expect(nr.vatPeriodStartMonth).toBe(2);
    expect(nr.nrVatGroup?.key).toBe("group_2");

    const other = withNrClientVatGroup(company, false);
    expect(other).toBe(company);
    expect(other.vatPeriodStartMonth).toBe(1);
    expect("nrVatGroup" in other).toBe(false);
  });
});
