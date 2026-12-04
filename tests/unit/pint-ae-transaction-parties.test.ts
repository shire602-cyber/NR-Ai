/**
 * T-202a (Codex #501 #502): the BTAE-01 beneficiary (free trade zone) and BTAE-14 principal
 * (disclosed agent) parties. The bundled schematron requires BuyerCustomerParty for flag
 * 1XXXXXXX (ibr-007-ae) and SellerSupplierParty for XXXXX1XX (ibr-137-ae), and the principal
 * must differ from the seller TRN (ibr-176-ae). The beneficiary id is free text (format not yet
 * defined), so only a non-empty check applies.
 */
import { describe, expect, it, vi } from "vitest";
import { generateEInvoiceXML, type EInvoiceOptions } from "../../server/services/einvoice.service";
import { preflightEInvoice } from "../../server/services/einvoice-submit.service";
import { validateEInvoiceXml } from "../../server/services/einvoice/validate";
import { fixtureCompany, PINT_AE_FIXTURES } from "../fixtures/pint-ae/fixtures";

vi.setConfig({ testTimeout: 60000 });

const standard = PINT_AE_FIXTURES.find((f) => f.name === "standard")!;
const invoiceWithDelivery = { ...standard.invoice, supplyDate: new Date("2027-01-31T08:00:00Z") };
const PRINCIPAL = "100987654300003";

const preflight = (options: EInvoiceOptions) =>
  preflightEInvoice(invoiceWithDelivery, standard.lines, fixtureCompany, {
    customer: standard.customer,
    options: { ...standard.opts, ...options },
  });
const rawXml = (options: EInvoiceOptions) =>
  generateEInvoiceXML(standard.invoice, standard.lines, fixtureCompany, standard.customer, {
    ...standard.opts,
    ...options,
  }).xml;
const compact = (xml: string) => xml.replace(/>\s+</g, "><");
const codes = (c: Awaited<ReturnType<typeof preflight>>) => c.issues.map((i) => i.code);
const ruleIds = async (xml: string) => {
  const v = await validateEInvoiceXml(xml);
  return { v, ids: v.schematron.errors.map((e) => e.id) };
};

describe("PINT AE transaction parties (BTAE-01, BTAE-14)", () => {
  it("emits BuyerCustomerParty for a free trade zone supply and the schematron agrees", async () => {
    const checked = await preflight({
      transactionFlags: { freeTradeZone: true },
      beneficiaryId: "  FTZ-BEN-0042 ",
    });
    expect(checked.issues).toEqual([]);
    const xml = checked.built!.xml;
    expect(xml).toMatch(/<cbc:ProfileExecutionID>1[01]{7}<\/cbc:ProfileExecutionID>/);
    expect(compact(xml)).toContain(
      "<cac:BuyerCustomerParty><cac:Party><cac:PartyIdentification><cbc:ID>FTZ-BEN-0042</cbc:ID>"
    );
    expect(xml).not.toContain("cac:SellerSupplierParty");
    // UBL 2.1 order: AccountingCustomerParty, then BuyerCustomerParty, then Delivery.
    expect(xml.indexOf("</cac:AccountingCustomerParty>")).toBeLessThan(
      xml.indexOf("<cac:BuyerCustomerParty>")
    );
    expect(xml.indexOf("</cac:BuyerCustomerParty>")).toBeLessThan(xml.indexOf("<cac:Delivery>"));
    expect(checked.validation?.valid).toBe(true);
    const { v, ids } = await ruleIds(xml);
    expect(v.schematron.available).toBe(true);
    expect(v.schematron.errors).toEqual([]);
    expect(ids).not.toContain("ibr-007-ae");
    expect(v.valid).toBe(true);
  });

  it("emits SellerSupplierParty for a disclosed agent invoice and the schematron agrees", async () => {
    const checked = await preflight({
      transactionFlags: { disclosedAgent: true },
      principalId: ` ${PRINCIPAL.slice(0, 3)}-${PRINCIPAL.slice(3)} `,
    });
    expect(checked.issues).toEqual([]);
    const xml = checked.built!.xml;
    expect(xml).toMatch(/<cbc:ProfileExecutionID>[01]{5}1[01]{2}<\/cbc:ProfileExecutionID>/);
    expect(compact(xml)).toContain(
      `<cac:SellerSupplierParty><cac:Party><cac:PartyIdentification><cbc:ID>${PRINCIPAL}</cbc:ID>`
    );
    expect(xml).not.toContain("cac:BuyerCustomerParty");
    expect(xml.indexOf("</cac:AccountingCustomerParty>")).toBeLessThan(
      xml.indexOf("<cac:SellerSupplierParty>")
    );
    expect(xml.indexOf("</cac:SellerSupplierParty>")).toBeLessThan(xml.indexOf("<cac:Delivery>"));
    const { v } = await ruleIds(xml);
    expect(v.schematron.errors).toEqual([]);
    expect(v.valid).toBe(true);
  });

  it("flags a missing identifier at preflight and the schematron fires on that XML", async () => {
    const ftz = await preflight({ transactionFlags: { freeTradeZone: true } });
    expect(codes(ftz)).toEqual(["EINVOICE_BENEFICIARY_REQUIRED"]);
    const ftzXml = rawXml({ transactionFlags: { freeTradeZone: true } });
    expect(ftzXml).not.toContain("cac:BuyerCustomerParty");
    expect((await ruleIds(ftzXml)).ids).toContain("ibr-007-ae");

    const blank = await preflight({
      transactionFlags: { freeTradeZone: true },
      beneficiaryId: "   ",
    });
    expect(codes(blank)).toEqual(["EINVOICE_BENEFICIARY_REQUIRED"]);

    const agent = await preflight({ transactionFlags: { disclosedAgent: true } });
    expect(codes(agent)).toEqual(["EINVOICE_PRINCIPAL_REQUIRED"]);
    const agentXml = rawXml({ transactionFlags: { disclosedAgent: true } });
    expect(agentXml).not.toContain("cac:SellerSupplierParty");
    expect((await ruleIds(agentXml)).ids).toContain("ibr-137-ae");

    const bad = await preflight({
      transactionFlags: { disclosedAgent: true },
      principalId: "123456789012345",
    });
    expect(codes(bad)).toEqual(["EINVOICE_PRINCIPAL_INVALID"]);
  });

  it("T-202c: the local ibr-132-ae mirror also checks the Principal ID like the bundled XSLT", async () => {
    const { runPintAeRules } = await import("../../server/services/einvoice/pint-ae-rules");
    const badId = "123456789012345";
    const bad = { transactionFlags: { disclosedAgent: true }, principalId: badId };
    expect(runPintAeRules(rawXml(bad)).map((f) => f.id)).toContain("ibr-132-ae");
    expect((await ruleIds(rawXml(bad))).ids).toContain("ibr-132-ae");
    const good = { transactionFlags: { disclosedAgent: true }, principalId: PRINCIPAL };
    expect(runPintAeRules(rawXml(good)).map((f) => f.id)).not.toContain("ibr-132-ae");
  });

  it.each(["100123456700003", "100-1234-5670-0003", " 1001 2345 6700 003 "])(
    "rejects a principal equal to the seller TRN (%s) and ibr-176-ae fires",
    async (principalId) => {
      const options = { transactionFlags: { disclosedAgent: true }, principalId };
      expect(codes(await preflight(options))).toEqual(["EINVOICE_PRINCIPAL_SAME_AS_SELLER"]);
      const { ids } = await ruleIds(rawXml(options));
      expect(ids).toContain("ibr-176-ae");
      expect(ids).not.toContain("ibr-137-ae");
    }
  );

  const creditNote = PINT_AE_FIXTURES.find((f) => f.name === "credit note")!;
  const creditOptions = (options: EInvoiceOptions) => ({ ...creditNote.opts, ...options });
  const creditXml = (options: EInvoiceOptions) =>
    generateEInvoiceXML(
      creditNote.invoice,
      creditNote.lines,
      fixtureCompany,
      creditNote.customer,
      creditOptions(options)
    ).xml;
  const creditPreflight = (options: EInvoiceOptions) =>
    preflightEInvoice(creditNote.invoice, creditNote.lines, fixtureCompany, {
      customer: creditNote.customer,
      options: creditOptions(options),
    });

  it("T-202e: a credit note carries the beneficiary party and validates clean", async () => {
    const checked = await creditPreflight({
      transactionFlags: { freeTradeZone: true },
      beneficiaryId: "FTZ-BEN-0042",
    });
    expect(checked.issues).toEqual([]);
    const xml = checked.built!.xml;
    expect(xml).toContain("<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>");
    expect(compact(xml)).toContain(
      "<cac:BuyerCustomerParty><cac:Party><cac:PartyIdentification><cbc:ID>FTZ-BEN-0042</cbc:ID>"
    );
    const { v } = await ruleIds(xml);
    expect(v.schematron.errors).toEqual([]);
    expect(v.valid).toBe(true);
  });

  it("T-202e: a credit note carries the principal party and validates clean", async () => {
    const checked = await creditPreflight({
      transactionFlags: { disclosedAgent: true },
      principalId: PRINCIPAL,
    });
    expect(checked.issues).toEqual([]);
    const xml = checked.built!.xml;
    expect(compact(xml)).toContain(
      `<cac:SellerSupplierParty><cac:Party><cac:PartyIdentification><cbc:ID>${PRINCIPAL}</cbc:ID>`
    );
    const { v } = await ruleIds(xml);
    expect(v.schematron.errors).toEqual([]);
    expect(v.valid).toBe(true);
  });

  it("T-202e: a credit note without the party fails ibr-007-ae and ibr-137-ae", async () => {
    const ftz = await ruleIds(creditXml({ transactionFlags: { freeTradeZone: true } }));
    expect(ftz.ids).toContain("ibr-007-ae");
    const agent = await ruleIds(creditXml({ transactionFlags: { disclosedAgent: true } }));
    expect(agent.ids).toContain("ibr-137-ae");
  });

  it("escapes & and < in the beneficiary and principal identifiers", () => {
    const xml = compact(
      rawXml({
        transactionFlags: { freeTradeZone: true, disclosedAgent: true },
        beneficiaryId: "A&B <Zone>",
        principalId: "P&Q <1>",
      })
    );
    expect(xml).toContain("<cbc:ID>A&amp;B &lt;Zone&gt;</cbc:ID>");
    expect(xml).toContain("<cbc:ID>P&amp;Q &lt;1&gt;</cbc:ID>");
    expect(xml).not.toContain("A&B <Zone>");
    expect(xml).not.toContain("P&Q <1>");
  });

  it("both flags together emit BuyerCustomerParty before SellerSupplierParty and validate clean", async () => {
    const checked = await preflight({
      transactionFlags: { freeTradeZone: true, disclosedAgent: true },
      beneficiaryId: "FTZ-BEN-0042",
      principalId: PRINCIPAL,
    });
    expect(checked.issues).toEqual([]);
    const xml = checked.built!.xml;
    const at = (s: string) => xml.indexOf(s);
    expect(at("</cac:AccountingCustomerParty>")).toBeLessThan(at("<cac:BuyerCustomerParty>"));
    expect(at("</cac:BuyerCustomerParty>")).toBeLessThan(at("<cac:SellerSupplierParty>"));
    expect(at("</cac:SellerSupplierParty>")).toBeLessThan(at("<cac:Delivery>"));
    const { v } = await ruleIds(xml);
    expect(v.schematron.errors).toEqual([]);
    expect(v.valid).toBe(true);
  });

  it("an invalid principal that skips preflight reaches the XSLT and fires ibr-132-ae", async () => {
    const { ids } = await ruleIds(
      rawXml({ transactionFlags: { disclosedAgent: true }, principalId: "100123456700004" })
    );
    expect(ids).toContain("ibr-132-ae");
  });
});
