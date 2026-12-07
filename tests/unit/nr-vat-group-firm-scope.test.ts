import { describe, it, expect } from "vitest";
import {
  currentVatPeriodForCompany,
  resolveNrClientVatPeriodStartMonth,
  withNrClientVatGroup,
} from "../../server/services/firm-clients.service";

// T-664: the hard-coded VAT-group name table is NR's own. A client another firm manages that
// happens to share a name must get its stored period start and no nrVatGroup override.
describe("NR VAT-group override is scoped to NR clients", () => {
  const NAME = "Shabelli"; // NR group_2 (period start month 2)

  it("NR's own client still gets the group month", () => {
    expect(resolveNrClientVatPeriodStartMonth(NAME, 1, "client", false)).toBe(2);
    expect(resolveNrClientVatPeriodStartMonth(NAME, 1, "client", false)).toBe(2);
  });

  it("another firm's client with the same name keeps its configured month", () => {
    expect(resolveNrClientVatPeriodStartMonth(NAME, 1, "client", true)).toBe(1);
    expect(resolveNrClientVatPeriodStartMonth(NAME, 7, "client", true)).toBe(7);
  });

  it("deadlines follow the configured month for the other firm's client", () => {
    const now = new Date("2026-03-10T00:00:00Z");
    const nr = currentVatPeriodForCompany(
      now,
      resolveNrClientVatPeriodStartMonth(NAME, 1, "client", false),
      "quarterly"
    );
    const other = currentVatPeriodForCompany(
      now,
      resolveNrClientVatPeriodStartMonth(NAME, 1, "client", true),
      "quarterly"
    );
    expect(nr.periodStart.getTime()).not.toBe(other.periodStart.getTime());
  });

  it("withNrClientVatGroup tags NR's client and leaves another firm's untouched", () => {
    const company = { name: NAME, companyType: "client", vatPeriodStartMonth: 1 };
    const nr = withNrClientVatGroup(company, false);
    expect(nr.vatPeriodStartMonth).toBe(2);
    expect(nr.nrVatGroup?.key).toBe("group_2");

    const other = withNrClientVatGroup(company, true);
    expect(other).toBe(company);
    expect(other.vatPeriodStartMonth).toBe(1);
    expect("nrVatGroup" in other).toBe(false);
  });
});
