/**
 * A2: outbound document coverage through the existing PINT AE payload builder. Each case builds
 * the XML the provider would receive and validates it with the vendored XSD, the official
 * schematron and the rule list: a rounding-heavy invoice, a foreign-currency invoice, a full
 * credit that mirrors its invoice, and a partial credit that references it.
 */
import { describe, expect, it } from "vitest";
import { PINT_AE_FIXTURES, fixtureCompany, type PintAeFixture } from "../fixtures/pint-ae/fixtures";
import { generateEInvoiceXML } from "../../server/services/einvoice.service";
import { validateEInvoiceXml } from "../../server/services/einvoice/validate";
import { children, first, parseXml, textAt } from "../../server/services/einvoice/dom";

const standard = PINT_AE_FIXTURES.find((f) => f.name === "standard") as PintAeFixture;
const credit = PINT_AE_FIXTURES.find((f) => f.name === "credit note") as PintAeFixture;
const foreign = PINT_AE_FIXTURES.find((f) => f.name === "foreign currency") as PintAeFixture;

function build(f: PintAeFixture) {
  return generateEInvoiceXML(f.invoice, f.lines, fixtureCompany, f.customer, f.opts);
}

function totals(xml: string) {
  const root = parseXml(xml).documentElement as unknown as Element;
  const money = (path: string) => Number(textAt(root, path));
  return {
    root,
    lineExtension: money("cac:LegalMonetaryTotal/cbc:LineExtensionAmount"),
    taxExclusive: money("cac:LegalMonetaryTotal/cbc:TaxExclusiveAmount"),
    taxInclusive: money("cac:LegalMonetaryTotal/cbc:TaxInclusiveAmount"),
    payable: money("cac:LegalMonetaryTotal/cbc:PayableAmount"),
    tax: money("cac:TaxTotal/cbc:TaxAmount"),
  };
}

const fils = (n: number) => Math.round(n * 100);

describe("A2 outbound coverage: rounding", () => {
  // 3 x 33.33 at 5%, a line with three decimals of quantity, and a 10% discount: nothing here
  // divides evenly, so every total depends on one consistent rounding rule.
  const rounding: PintAeFixture = {
    ...standard,
    invoice: {
      ...standard.invoice,
      number: "INV-2027-0100",
      discountType: null,
      discountValue: null,
      discountAmount: 0,
      subtotal: 183.31,
      vatAmount: 9.17,
      total: 192.48,
    } as PintAeFixture["invoice"],
    lines: [
      {
        ...standard.lines[0],
        description: "Odd price",
        quantity: 3,
        unitPrice: 33.33,
        discountType: null,
        discountValue: null,
        discountAmount: 0,
      },
      {
        ...standard.lines[1],
        description: "Metered usage",
        quantity: 1.333,
        unitPrice: 62.15,
        discountType: "percent",
        discountValue: 10,
        discountAmount: 8.28,
      },
    ],
  };

  it("keeps integer-fils totals consistent and valid", async () => {
    const { xml } = build(rounding);
    const t = totals(xml);
    // Line net amounts sum to the document net; tax is computed on the document net.
    expect(fils(t.taxExclusive)).toBe(fils(t.lineExtension));
    expect(fils(t.taxInclusive)).toBe(fils(t.taxExclusive) + fils(t.tax));
    expect(fils(t.payable)).toBe(fils(t.taxInclusive));
    const r = await validateEInvoiceXml(xml);
    expect(r.xsd.errors).toEqual([]);
    expect(r.schematron.errors).toEqual([]);
    expect(r.rules.errors).toEqual([]);
    expect(r.valid).toBe(true);
  }, 60_000);
});

describe("A2 outbound coverage: foreign currency", () => {
  it("states the tax in document currency and in AED at the invoice rate", async () => {
    const { xml } = build(foreign);
    const root = parseXml(xml).documentElement as unknown as Element;
    expect(textAt(root, "cbc:DocumentCurrencyCode")).toBe("USD");
    expect(textAt(root, "cbc:TaxCurrencyCode")).toBe("AED");
    const taxTotals = children(root, "cac:TaxTotal");
    expect(taxTotals).toHaveLength(2);
    const usd = Number(textAt(taxTotals[0], "cbc:TaxAmount"));
    const aed = Number(textAt(taxTotals[1], "cbc:TaxAmount"));
    expect(usd).toBe(50);
    expect(fils(aed)).toBe(Math.round(fils(usd) * 3.6725));
    expect(textAt(root, "cac:TaxExchangeRate/cbc:CalculationRate")).toBe("3.6725");
    expect((await validateEInvoiceXml(xml)).valid).toBe(true);
  }, 60_000);
});

describe("A2 outbound coverage: linked credits", () => {
  it("a full credit mirrors its invoice and references it", async () => {
    const { xml } = build(credit);
    const root = parseXml(xml).documentElement as unknown as Element;
    expect(root.localName).toBe("CreditNote");
    expect(textAt(root, "cbc:CreditNoteTypeCode")).toBe("381");
    const reference = first(root, "cac:BillingReference/cac:InvoiceDocumentReference");
    expect(textAt(reference as Element, "cbc:ID")).toBe(credit.opts.originalInvoice?.number);
    const t = totals(xml);
    // Amounts are stated positive on a UBL CreditNote, equal to the credited amounts.
    expect(t.payable).toBe(525);
    expect((await validateEInvoiceXml(xml)).valid).toBe(true);
  }, 60_000);

  it("a partial credit states only the credited part and still references the invoice", async () => {
    const partial: PintAeFixture = {
      ...credit,
      invoice: {
        ...credit.invoice,
        number: "CN-2027-0002",
        subtotal: -200,
        vatAmount: -10,
        total: -210,
      } as PintAeFixture["invoice"],
      lines: [
        { ...credit.lines[0], description: "[Credit] Partial service credit", unitPrice: 200 },
      ],
    };
    const { xml, documentType } = build(partial);
    expect(documentType).toBe("381");
    const t = totals(xml);
    expect(t.payable).toBe(210);
    expect(t.tax).toBe(10);
    const root = t.root;
    expect(
      textAt(first(root, "cac:BillingReference/cac:InvoiceDocumentReference") as Element, "cbc:ID")
    ).toBe(partial.opts.originalInvoice?.number);
    const r = await validateEInvoiceXml(xml);
    expect(r.rules.errors).toEqual([]);
    expect(r.valid).toBe(true);
  }, 60_000);
});
