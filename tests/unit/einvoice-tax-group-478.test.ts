import { describe, expect, it } from "vitest";
import type { Company } from "../../shared/schema";
import {
  invoiceIntraGroup,
  invoiceReportingRequired,
  projectInvoiceTracks,
} from "../../server/services/einvoice/reporting";
import {
  INTRA_GROUP_EXCLUSION_FROM,
  INTRA_GROUP_EXCLUSION_TO,
  intraGroupEvidence,
  resolverFor,
} from "../../server/services/einvoice/tax-group";
import { taxGroupMembershipBody } from "../../shared/validators/einvoice-tax-group";

// #478: MD 197/2026 Art 2: same registered VAT group, 24 months from 1 Jan 2027, fail closed.
const GROUP = "100999888700003";
const OTHER_GROUP = "100111222300003";
const BUYER = "11111111-1111-4111-8111-111111111111";
const OTHER_BUYER = "22222222-2222-4222-8222-222222222222";
const company = { einvoiceScope: "b2b", einvoiceGoLiveDate: "2026-07-01" } as Company;
const now = new Date("2027-03-01T08:00:00Z");

const membership = (over: Record<string, unknown>) => ({
  contactId: null as string | null,
  groupTrn: GROUP,
  effectiveFrom: "2026-01-01",
  effectiveTo: null as string | null,
  evidenceRef: "FTA group certificate 123",
  ...over,
});
const rows = [membership({}), membership({ contactId: BUYER })];

const invoice = (date: string, contactId = BUYER) => ({
  id: "inv",
  contactId,
  source: "app",
  buyerType: "business" as const,
  einvoiceBuyerContactId: null,
  customerTrn: "100765432100003",
  date: new Date(`${date}T08:00:00Z`),
  supplyDate: null,
  status: "sent",
  einvoiceStatus: "generated",
  einvoiceProvider: null,
  einvoiceSubmittedAt: null,
  einvoiceProviderMessageId: null,
});

describe("intraGroupEvidence (effective-dated, fail closed)", () => {
  it("exclusion window is 1 Jan 2027 through 31 Dec 2028", () => {
    expect(INTRA_GROUP_EXCLUSION_FROM).toBe("2027-01-01");
    expect(INTRA_GROUP_EXCLUSION_TO).toBe("2028-12-31");
  });

  it("same group inside the window is excluded, on both boundary days", () => {
    for (const day of ["2027-01-01", "2027-06-15", "2028-12-31"]) {
      expect(intraGroupEvidence(rows, BUYER, day)).toEqual({
        sameGroup: true,
        verified: true,
        groupTrn: GROUP,
      });
    }
  });

  it("the day before the window and the day after it expires are not excluded", () => {
    expect(intraGroupEvidence(rows, BUYER, "2026-12-31")).toBeNull();
    expect(intraGroupEvidence(rows, BUYER, "2029-01-01")).toBeNull();
  });

  it("a buyer in another group, or with no record, is not excluded", () => {
    const other = [membership({}), membership({ contactId: BUYER, groupTrn: OTHER_GROUP })];
    expect(intraGroupEvidence(other, BUYER, "2027-06-15")).toBeNull();
    expect(intraGroupEvidence(rows, OTHER_BUYER, "2027-06-15")).toBeNull();
    expect(intraGroupEvidence(rows, null, "2027-06-15")).toBeNull();
    expect(intraGroupEvidence([membership({ contactId: BUYER })], BUYER, "2027-06-15")).toBeNull();
  });

  it("membership dates are honoured (not yet joined, already left)", () => {
    const joined = [membership({}), membership({ contactId: BUYER, effectiveFrom: "2027-07-01" })];
    expect(intraGroupEvidence(joined, BUYER, "2027-06-30")).toBeNull();
    expect(intraGroupEvidence(joined, BUYER, "2027-07-01")).not.toBeNull();
    const left = [membership({}), membership({ contactId: BUYER, effectiveTo: "2027-09-30" })];
    expect(intraGroupEvidence(left, BUYER, "2027-09-30")).not.toBeNull();
    expect(intraGroupEvidence(left, BUYER, "2027-10-01")).toBeNull();
  });

  it("evidence without an evidence reference or a valid group TRN does not count", () => {
    expect(
      intraGroupEvidence(
        [membership({}), membership({ contactId: BUYER, evidenceRef: " " })],
        BUYER,
        "2027-06-15"
      )
    ).toBeNull();
    const bad = { groupTrn: "123" };
    expect(
      intraGroupEvidence(
        [membership(bad), membership({ ...bad, contactId: BUYER })],
        BUYER,
        "2027-06-15"
      )
    ).toBeNull();
  });
});

describe("production reporting path uses the evidence", () => {
  const resolver = resolverFor(rows);

  it("in-scope seller, business buyer, 2027 transaction in the same group: no mandatory deadline", () => {
    const tracks = projectInvoiceTracks(
      invoice("2027-03-01"),
      null,
      company,
      now,
      "100765432100003",
      undefined,
      resolver
    );
    expect(tracks).toMatchObject({
      reportingRequired: false,
      reporting: "not_required",
      reportBy: null,
    });
    // Delivery is unchanged, so voluntary issuance still works.
    expect(tracks.delivery).not.toBe("not_applicable");
  });

  it("without the evidence the same invoice is mandatory with a deadline", () => {
    const tracks = projectInvoiceTracks(invoice("2027-03-01"), null, company, now);
    expect(tracks).toMatchObject({ reportingRequired: true, reportBy: "2027-03-15" });
  });

  it("a buyer in another group is mandatory", () => {
    const tracks = projectInvoiceTracks(
      invoice("2027-03-01", OTHER_BUYER),
      null,
      company,
      now,
      undefined,
      undefined,
      resolver
    );
    expect(tracks.reportingRequired).toBe(true);
  });

  it("the day after the exclusion expires is mandatory", () => {
    const later = new Date("2029-01-05T08:00:00Z");
    const t = (date: string) =>
      projectInvoiceTracks(invoice(date), null, company, later, undefined, undefined, resolver);
    expect(t("2028-12-31").reportingRequired).toBe(false);
    expect(t("2029-01-01").reportingRequired).toBe(true);
  });

  it("the invoice issue date decides, not the supply date", () => {
    const t = (date: string, supply: string) =>
      projectInvoiceTracks(
        { ...invoice(date), supplyDate: new Date(`${supply}T08:00:00Z`) },
        null,
        company,
        new Date("2029-02-01T08:00:00Z"),
        undefined,
        undefined,
        resolver
      ).reportingRequired;
    // Supplied inside the window but invoiced after it: mandatory.
    expect(t("2029-01-05", "2028-12-28")).toBe(true);
    // Supplied before the window but invoiced inside it, within the group: excluded.
    expect(t("2027-01-03", "2026-12-29")).toBe(false);
  });

  it("the write path (issued XML) applies the same decision", () => {
    const xml = `<Invoice xmlns:cac="urn:oasis:names:specification:ubl:schema:xsd:CommonAggregateComponents-2" xmlns:cbc="urn:oasis:names:specification:ubl:schema:xsd:CommonBasicComponents-2"><cbc:IssueDate>2027-03-01</cbc:IssueDate><cac:AccountingCustomerParty><cac:Party><cac:PartyTaxScheme><cbc:CompanyID>100765432100003</cbc:CompanyID><cac:TaxScheme><cbc:ID>VAT</cbc:ID></cac:TaxScheme></cac:PartyTaxScheme></cac:Party></cac:AccountingCustomerParty></Invoice>`;
    const issued = { ...invoice("2027-03-01"), einvoiceXml: xml };
    const evidence = invoiceIntraGroup(resolver, issued);
    expect(evidence).toMatchObject({ sameGroup: true, verified: true });
    expect(
      invoiceReportingRequired(issued, company, now, issued.customerTrn, undefined, evidence)
    ).toBe(false);
    expect(invoiceReportingRequired(issued, company, now)).toBe(true);
  });
});

describe("taxGroupMembershipBody", () => {
  const ok = {
    groupTrn: "100 9998 8870 0003",
    effectiveFrom: "2027-01-01",
    evidenceRef: "FTA cert",
  };
  it("normalises the TRN and defaults to the company itself", () => {
    expect(taxGroupMembershipBody.parse(ok)).toMatchObject({
      groupTrn: GROUP,
      contactId: null,
      effectiveTo: null,
    });
  });
  it("requires evidence, a valid TRN and an ordered range", () => {
    expect(taxGroupMembershipBody.safeParse({ ...ok, evidenceRef: "" }).success).toBe(false);
    expect(taxGroupMembershipBody.safeParse({ ...ok, groupTrn: "123" }).success).toBe(false);
    expect(taxGroupMembershipBody.safeParse({ ...ok, effectiveTo: "2026-12-31" }).success).toBe(
      false
    );
    expect(taxGroupMembershipBody.safeParse({ ...ok, extra: 1 }).success).toBe(false);
  });
});
