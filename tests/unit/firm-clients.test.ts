import { describe, it, expect } from "vitest";
import {
  mapImportRow,
  validateImportedClient,
  normaliseEmirate,
  normaliseFiscalYearStartMonth,
  normaliseNrClientVatGroupName,
  normaliseServiceScope,
  normaliseVatCloseGroup,
  normaliseVatFiling,
  nrClientVatGroupForName,
  resolveNrClientVatPeriodStartMonth,
  corporateTaxWindow,
  currentVatPeriodForCompany,
  nextCorporateTaxFilingWindow,
  vatPeriodStartMonthForNrClientName,
  vatCohortFromPeriodStart,
} from "../../server/services/firm-clients.service";

describe("firm-clients.service: import mapping", () => {
  describe("mapImportRow", () => {
    it("extracts the company name from a canonical column", () => {
      const result = mapImportRow({ name: "Al Majid Trading LLC" }, true);
      if ("error" in result) throw new Error("expected mapped row");
      expect(result.name).toBe("Al Majid Trading LLC");
    });

    it("falls back to common header variations", () => {
      const cases = [
        { "Company Name": "Acme LLC" },
        { company_name: "Acme LLC" },
        { "Client Name": "Acme LLC" },
        { "Business Name": "Acme LLC" },
      ];
      for (const row of cases) {
        const result = mapImportRow(row, true);
        if ("error" in result) throw new Error(`mapping failed for ${JSON.stringify(row)}`);
        expect(result.name).toBe("Acme LLC");
      }
    });

    it("returns an error when the name is missing", () => {
      const result = mapImportRow({ email: "a@b.com" }, true);
      expect("error" in result).toBe(true);
      if ("error" in result) {
        expect(result.error).toMatch(/name is required/i);
      }
    });

    it("returns an error for whitespace-only names", () => {
      const result = mapImportRow({ name: "   " }, true);
      expect("error" in result).toBe(true);
    });

    it("trims whitespace from extracted values", () => {
      const result = mapImportRow({ name: "  Acme LLC  ", email: "  a@b.com  " }, true);
      if ("error" in result) throw new Error("expected mapped row");
      expect(result.name).toBe("Acme LLC");
      expect(result.contactEmail).toBe("a@b.com");
    });

    it("maps the broad column-header alias set", () => {
      const result = mapImportRow(
        {
          "Company Name": "Acme LLC",
          TRN: "100200300400500",
          Phone: "+971501234567",
          "E-mail": "ops@acme.ae",
          Address: "Dubai",
          Industry: "Construction",
          Website: "https://acme.ae",
          "VAT Close Group": "Jan / Apr / Jul / Oct",
          "Financial Year Start": "April",
          "Corporate Tax ID": "CT-1002345678",
        },
        true
      );
      if ("error" in result) throw new Error("expected mapped row");
      expect(result).toMatchObject({
        name: "Acme LLC",
        trnVatNumber: "100200300400500",
        contactPhone: "+971501234567",
        contactEmail: "ops@acme.ae",
        businessAddress: "Dubai",
        industry: "Construction",
        websiteUrl: "https://acme.ae",
        vatPeriodStartMonth: 1,
        fiscalYearStartMonth: 4,
        corporateTaxId: "CT-1002345678",
      });
    });

    it("maps engagement service scope columns for NR service classification", () => {
      const result = mapImportRow(
        {
          "Company Name": "Scoped Client LLC",
          "Services Included": "VAT, bookkeeping, corporate tax",
        },
        true
      );
      if ("error" in result) throw new Error("expected mapped row");
      expect(result.serviceScope).toEqual(["vat", "bookkeeping", "corporate_tax"]);
    });

    it("auto-assigns submitted NR clients to their VAT group when no close group is supplied", () => {
      const result = mapImportRow(
        {
          "Company Name": "AL INTIFA BUILDING MATERIALS LLC",
        },
        true
      );
      if ("error" in result) throw new Error("expected mapped row");
      expect(result.vatPeriodStartMonth).toBe(1);
    });

    it("keeps an explicit import close group ahead of the NR name mapping", () => {
      const result = mapImportRow(
        {
          "Company Name": "AL INTIFA BUILDING MATERIALS LLC",
          "VAT Close Group": "Feb / May / Aug / Nov",
        },
        true
      );
      if ("error" in result) throw new Error("expected mapped row");
      expect(result.vatPeriodStartMonth).toBe(2);
    });
  });

  describe("normaliseEmirate", () => {
    it("passes canonical values through", () => {
      expect(normaliseEmirate("dubai")).toBe("dubai");
      expect(normaliseEmirate("abu_dhabi")).toBe("abu_dhabi");
    });

    it("converts spaces to underscores and lowercases", () => {
      expect(normaliseEmirate("Abu Dhabi")).toBe("abu_dhabi");
      expect(normaliseEmirate("  Ras Al Khaimah ")).toBe("ras_al_khaimah");
    });

    it("returns empty for unknown emirates so callers can default", () => {
      expect(normaliseEmirate("Riyadh")).toBe("");
      expect(normaliseEmirate("")).toBe("");
    });
  });

  describe("normaliseVatFiling", () => {
    it("passes canonical values through", () => {
      expect(normaliseVatFiling("monthly")).toBe("monthly");
      expect(normaliseVatFiling("quarterly")).toBe("quarterly");
    });

    it("lowercases mixed-case input", () => {
      expect(normaliseVatFiling("Quarterly")).toBe("quarterly");
    });

    it("drops unknown frequencies", () => {
      expect(normaliseVatFiling("weekly")).toBe("");
    });
  });

  describe("normaliseServiceScope", () => {
    it("detects the core NRA service lanes from bookkeeper-friendly text", () => {
      expect(
        normaliseServiceScope("VAT returns + monthly close + corporate tax + trial balance review")
      ).toEqual(["vat", "bookkeeping", "corporate_tax", "accounting"]);
    });

    it("returns undefined for blank service scope cells", () => {
      expect(normaliseServiceScope("")).toBeUndefined();
    });
  });

  describe("bulk-import tax month normalisers", () => {
    it("maps the three VAT close groups to the stored VAT period start month", () => {
      expect(normaliseVatCloseGroup("Jan / Apr / Jul / Oct")).toBe(1);
      expect(normaliseVatCloseGroup("Feb, May, Aug, Nov")).toBe(2);
      expect(normaliseVatCloseGroup("Mar Jun Sep Dec")).toBe(3);
    });

    it("maps a single close month to its VAT close group", () => {
      expect(normaliseVatCloseGroup("January")).toBe(1);
      expect(normaliseVatCloseGroup("May")).toBe(2);
      expect(normaliseVatCloseGroup("September")).toBe(3);
    });

    it("parses financial year start month names and numbers", () => {
      expect(normaliseFiscalYearStartMonth("April")).toBe(4);
      expect(normaliseFiscalYearStartMonth("Sep")).toBe(9);
      expect(normaliseFiscalYearStartMonth("12")).toBe(12);
      expect(normaliseFiscalYearStartMonth("Not a month")).toBeUndefined();
    });
  });

  describe("submitted NR VAT group assignments", () => {
    it("normalises legal suffixes, punctuation, notes, and casing", () => {
      expect(normaliseNrClientVatGroupName("FATMA RASHED TRADING(L.L.C) (new clinet)")).toBe(
        "fatma rashed trading"
      );
    });

    it("maps the submitted Group 1 clients to the first VAT close cohort", () => {
      expect(vatPeriodStartMonthForNrClientName("Al ain business Center")).toBe(1);
      expect(vatPeriodStartMonthForNrClientName("OLYMPIC ARAN GENERAL TRADING LLC")).toBe(1);
      expect(nrClientVatGroupForName("sufretna")).toMatchObject({
        key: "group_1",
        label: "Group 1",
      });
    });

    it("maps the submitted Group 2 clients to the second VAT close cohort", () => {
      expect(vatPeriodStartMonthForNrClientName("FATMA RASHED TRADING(L.L.C) (new client)")).toBe(
        2
      );
      expect(vatPeriodStartMonthForNrClientName("RAWDHA AL SHARQ TECHNOLOGY LLC")).toBe(2);
      expect(nrClientVatGroupForName("mowlid cargo")).toMatchObject({
        key: "group_2",
        label: "Group 2",
      });
    });

    it("maps the submitted Group 3 clients to the third VAT close cohort", () => {
      expect(vatPeriodStartMonthForNrClientName("AbdulKader Food Stuff L.L.C.")).toBe(3);
      expect(vatPeriodStartMonthForNrClientName("Muradso Computer")).toBe(3);
      expect(nrClientVatGroupForName("next generation")).toMatchObject({
        key: "group_3",
        label: "Group 3",
      });
    });

    it("falls back to the configured VAT period start for clients outside the submitted list", () => {
      expect(resolveNrClientVatPeriodStartMonth("Acme LLC", 12, null, false)).toBe(12);
    });

    it("does not apply submitted NR grouping to self-service customer companies", () => {
      expect(resolveNrClientVatPeriodStartMonth("Shabelli", 1, "customer", false)).toBe(1);
    });
  });

  describe("validateImportedClient", () => {
    it("accepts a valid mapped row", () => {
      const result = validateImportedClient({
        name: "Acme LLC",
        trnVatNumber: "",
        industry: "",
        legalStructure: "",
        contactEmail: "",
        contactPhone: "",
        businessAddress: "",
        emirate: "",
        vatFilingFrequency: "",
        vatPeriodStartMonth: undefined,
        fiscalYearStartMonth: undefined,
        corporateTaxId: "",
        registrationNumber: "",
        websiteUrl: "",
      });
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.value.name).toBe("Acme LLC");
    });

    it("rejects rows with an invalid email", () => {
      const result = validateImportedClient({
        name: "Acme LLC",
        contactEmail: "not-an-email",
        trnVatNumber: "",
        industry: "",
        legalStructure: "",
        contactPhone: "",
        businessAddress: "",
        emirate: "",
        vatFilingFrequency: "",
        vatPeriodStartMonth: undefined,
        fiscalYearStartMonth: undefined,
        corporateTaxId: "",
        registrationNumber: "",
        websiteUrl: "",
      });
      expect(result.ok).toBe(false);
    });

    it("treats empty strings as acceptable absence", () => {
      const result = validateImportedClient({
        name: "Acme LLC",
        trnVatNumber: "",
        industry: "",
        legalStructure: "",
        contactEmail: "",
        contactPhone: "",
        businessAddress: "",
        emirate: "",
        vatFilingFrequency: "",
        vatPeriodStartMonth: undefined,
        fiscalYearStartMonth: undefined,
        corporateTaxId: "",
        registrationNumber: "",
        websiteUrl: "",
      });
      expect(result.ok).toBe(true);
    });
  });

  describe("VAT cohort and filing windows", () => {
    it("maps quarterly clients into the three FTA closing cohorts", () => {
      expect(vatCohortFromPeriodStart(1, "quarterly")).toMatchObject({
        key: "jan_apr_jul_oct",
        label: "Jan / Apr / Jul / Oct",
        closeMonths: [1, 4, 7, 10],
      });
      expect(vatCohortFromPeriodStart(2, "quarterly")).toMatchObject({
        key: "feb_may_aug_nov",
        label: "Feb / May / Aug / Nov",
        closeMonths: [2, 5, 8, 11],
      });
      expect(vatCohortFromPeriodStart(3, "quarterly")).toMatchObject({
        key: "mar_jun_sep_dec",
        label: "Mar / Jun / Sep / Dec",
        closeMonths: [3, 6, 9, 12],
      });
    });

    it("keeps monthly filers separate from the quarterly production board", () => {
      expect(vatCohortFromPeriodStart(1, "monthly")).toMatchObject({
        key: "monthly",
        label: "Monthly",
        closeMonths: [1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12],
      });
    });

    it("puts an annual filer in the quarterly cohort of its start month, not a Dec annual one", () => {
      for (const frequency of ["annually", "Annually", "annual"]) {
        expect(vatCohortFromPeriodStart(1, frequency)).toMatchObject({
          key: "jan_apr_jul_oct",
          closeMonths: [1, 4, 7, 10],
        });
        expect(vatCohortFromPeriodStart(3, frequency)).toMatchObject({
          key: "mar_jun_sep_dec",
          label: "Mar / Jun / Sep / Dec",
        });
      }
      expect(vatCohortFromPeriodStart(1, "annually")).toEqual(
        vatCohortFromPeriodStart(1, "quarterly")
      );
    });

    it("calculates the latest completed VAT filing period and 28-day due date", () => {
      const window = currentVatPeriodForCompany(new Date("2026-05-16T12:00:00Z"), 1, "quarterly");
      expect(window.periodStart.toISOString()).toBe("2026-01-01T00:00:00.000Z");
      expect(window.periodEnd.toISOString()).toBe("2026-03-31T00:00:00.000Z");
      expect(window.dueDate.toISOString()).toBe("2026-04-28T00:00:00.000Z");
    });

    it("uses Group 3's Mar-May VAT filing window during June", () => {
      const window = currentVatPeriodForCompany(new Date("2026-06-27T12:00:00Z"), 3, "quarterly");
      expect(window.periodStart.toISOString()).toBe("2026-03-01T00:00:00.000Z");
      expect(window.periodEnd.toISOString()).toBe("2026-05-31T00:00:00.000Z");
      expect(window.dueDate.toISOString()).toBe("2026-06-28T00:00:00.000Z");
    });

    it("handles VAT periods that start in the prior calendar year", () => {
      const window = currentVatPeriodForCompany(new Date("2026-01-15T12:00:00Z"), 3, "quarterly");
      expect(window.periodStart.toISOString()).toBe("2025-09-01T00:00:00.000Z");
      expect(window.periodEnd.toISOString()).toBe("2025-11-30T00:00:00.000Z");
      expect(window.dueDate.toISOString()).toBe("2025-12-28T00:00:00.000Z");
    });
  });

  describe("corporate tax filing windows", () => {
    it("calculates the financial-year end and nine-month filing due date", () => {
      const window = corporateTaxWindow(new Date("2026-05-16T12:00:00Z"), 1);
      expect(window.periodStart.toISOString()).toBe("2026-01-01T00:00:00.000Z");
      expect(window.periodEnd.toISOString()).toBe("2026-12-31T00:00:00.000Z");
      expect(window.dueDate.toISOString()).toBe("2027-09-30T00:00:00.000Z");
    });

    it("uses the previous financial year when the start month has not arrived yet", () => {
      const window = corporateTaxWindow(new Date("2026-02-15T12:00:00Z"), 4);
      expect(window.periodStart.toISOString()).toBe("2025-04-01T00:00:00.000Z");
      expect(window.periodEnd.toISOString()).toBe("2026-03-31T00:00:00.000Z");
      expect(window.dueDate.toISOString()).toBe("2026-12-31T00:00:00.000Z");
    });

    it("surfaces the latest completed tax period until its filing deadline passes", () => {
      const window = nextCorporateTaxFilingWindow(new Date("2026-05-16T12:00:00Z"), 1);
      expect(window.periodStart.toISOString()).toBe("2025-01-01T00:00:00.000Z");
      expect(window.periodEnd.toISOString()).toBe("2025-12-31T00:00:00.000Z");
      expect(window.dueDate.toISOString()).toBe("2026-09-30T00:00:00.000Z");
    });
  });
});
