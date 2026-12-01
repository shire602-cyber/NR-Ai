/**
 * R07-04 / R07-05: generated PINT AE XML for the fixture documents passes the
 * UBL 2.1 XSD, the official OpenPeppol PINT AE schematron (2026.11 = PINT AE 1.0.5, vendored
 * under server/assets/einvoice/) and the TypeScript rule list, with the right
 * tax categories and exemption reasons per line.
 */
import { describe, expect, it } from "vitest";
import {
  PINT_AE_FIXTURES,
  debitNoteFixture,
  fixtureCompany,
  type PintAeFixture,
} from "../fixtures/pint-ae/fixtures";
import {
  frozenEInvoiceLineCurrencyIssue,
  generateEInvoiceXML,
  validateForEInvoicing,
} from "../../server/services/einvoice.service";
import { PINT_AE_SCHEMATRON_VERSION } from "../../server/services/einvoice/schematron-version";
import {
  artefactStatus,
  runPintAeSchematron,
  validateEInvoiceXml,
} from "../../server/services/einvoice/validate";
import { runPintAeRules } from "../../server/services/einvoice/pint-ae-rules";
import { children, first, parseXml, textAt } from "../../server/services/einvoice/dom";

function generate(f: PintAeFixture) {
  return generateEInvoiceXML(f.invoice, f.lines, fixtureCompany, f.customer, f.opts);
}

function categories(xml: string) {
  const root = parseXml(xml).documentElement as unknown as Element;
  const lineTag = root.localName === "CreditNote" ? "cac:CreditNoteLine" : "cac:InvoiceLine";
  return children(root, lineTag).map((l) => textAt(l, "cac:Item/cac:ClassifiedTaxCategory/cbc:ID"));
}

describe("PINT AE artefacts are vendored", () => {
  it("has the UBL 2.1 XSD and the PINT AE 2026.11 (1.0.5) schematron", () => {
    expect(artefactStatus()).toEqual({
      xsd: true,
      schematron: true,
      schematronVersion: PINT_AE_SCHEMATRON_VERSION,
    });
    // The bundle shipped is 1.0.5 (2026.11); a rollback to 2026.5 must also revisit the
    // ibr-128-ae, ibr-123-ae and aligned-ibrp-ae-06 assertions below, which are 1.0.5 behaviour.
    expect(PINT_AE_SCHEMATRON_VERSION).toBe("2026.11");
    expect(PINT_AE_SCHEMATRON_VERSION).toMatch(/^\d{4}\.\d+$/);
  });
});

describe("R07-04 seven fixture documents validate with zero errors", () => {
  it("covers standard, zero-rated export, exempt, out of scope, reverse charge, credit note and foreign currency", () => {
    expect(PINT_AE_FIXTURES.map((f) => f.name)).toEqual([
      "standard",
      "zero-rated export",
      "exempt",
      "out of scope",
      "reverse charge",
      "credit note",
      "foreign currency",
    ]);
  });

  for (const f of [...PINT_AE_FIXTURES, debitNoteFixture]) {
    it(`${f.name}: XSD + schematron + rule list`, async () => {
      expect(
        validateForEInvoicing(f.invoice, f.lines, fixtureCompany, {
          customer: f.customer,
          originalInvoice: f.opts.originalInvoice ?? null,
          lineExtras: f.opts.lineExtras,
        })
      ).toEqual([]);
      const { xml, documentType } = generate(f);
      expect(documentType).toBe(f.expectTypeCode);
      const r = await validateEInvoiceXml(xml);
      expect(r.xsd.available).toBe(true);
      expect(r.schematron.available).toBe(true);
      expect(r.xsd.errors).toEqual([]);
      expect(r.schematron.errors).toEqual([]);
      expect(r.rules.errors).toEqual([]);
      expect(r.valid).toBe(true);
    }, 60_000);
  }
});

describe("R07-04 mandatory PINT AE content", () => {
  const { xml } = generate(PINT_AE_FIXTURES[0]);
  const root = parseXml(xml).documentElement as unknown as Element;
  const seller = first(root, "cac:AccountingSupplierParty/cac:Party") as Element;
  const buyer = first(root, "cac:AccountingCustomerParty/cac:Party") as Element;

  it("carries seller and buyer EndpointID with the 0235 scheme", () => {
    expect(first(seller, "cbc:EndpointID")?.getAttribute("schemeID")).toBe("0235");
    expect(textAt(seller, "cbc:EndpointID")).toBe("1001234567");
    expect(textAt(buyer, "cbc:EndpointID")).toBe("1007654321");
  });

  it("carries postal addresses with city and emirate code for both parties", () => {
    expect(textAt(seller, "cac:PostalAddress/cbc:CityName")).toBe("Dubai");
    expect(textAt(seller, "cac:PostalAddress/cbc:CountrySubentity")).toBe("DXB");
    expect(textAt(buyer, "cac:PostalAddress/cbc:StreetName")).toBeTruthy();
    expect(textAt(buyer, "cac:PostalAddress/cbc:CountrySubentity")).toBe("DXB");
  });

  it("carries the trade licence with its authority, IssueTime, DueDate, payment means and terms", () => {
    const legal = first(seller, "cac:PartyLegalEntity/cbc:CompanyID");
    expect(legal?.getAttribute("schemeAgencyID")).toBe("TL");
    expect(legal?.getAttribute("schemeAgencyName")).toContain("Dubai");
    expect(textAt(root, "cbc:IssueTime")).toBe("13:30:00");
    expect(textAt(root, "cbc:DueDate")).toBe("2027-02-14");
    expect(textAt(root, "cac:PaymentMeans/cbc:PaymentMeansCode")).toBe("30");
    expect(textAt(root, "cac:PaymentMeans/cac:PayeeFinancialAccount/cbc:ID")).toMatch(/^AE\d{21}$/);
    expect(textAt(root, "cac:PaymentTerms/cbc:Note")).toBe("Net 30 days");
  });

  it.each([
    ["2026-12-31T19:59:59.999Z", "2026-12-31", "23:59:59"],
    ["2026-12-31T20:00:00.000Z", "2027-01-01", "00:00:00"],
    ["2026-12-31T20:30:45.000Z", "2027-01-01", "00:30:45"],
    ["2027-01-01T00:00:00.000Z", "2027-01-01", "00:00:00"],
    ["2027-01-01T23:59:59.999Z", "2027-01-01", "23:59:59"],
  ])("pairs %s with its UAE business date and clock time", (date, expectedDate, expectedTime) => {
    const f = PINT_AE_FIXTURES[0];
    const { xml: issued } = generateEInvoiceXML(
      { ...f.invoice, date: new Date(date) },
      f.lines,
      fixtureCompany,
      f.customer
    );
    const document = parseXml(issued).documentElement;
    expect(textAt(document, "cbc:IssueDate")).toBe(expectedDate);
    expect(textAt(document, "cbc:IssueTime")).toBe(expectedTime);
  });

  it("states document and line allowances so the totals reconcile", () => {
    const docAllowance = children(root, "cac:AllowanceCharge")[0];
    expect(textAt(docAllowance, "cbc:Amount")).toBe("50.00");
    const line1 = children(root, "cac:InvoiceLine")[0];
    expect(textAt(line1, "cac:AllowanceCharge/cbc:Amount")).toBe("60.00");
    expect(textAt(root, "cac:LegalMonetaryTotal/cbc:TaxExclusiveAmount")).toBe("1690.00");
    expect(textAt(root, "cac:LegalMonetaryTotal/cbc:PayableAmount")).toBe("1774.50");
  });

  it("leaves the signature to the ASP and says so", () => {
    expect(xml).toContain("Digital signature is applied by the Accredited Service Provider");
    expect(xml).not.toContain("<ds:Signature");
  });

  it("states AED VAT, exchange rate and AED total for a foreign-currency invoice", () => {
    const fx = PINT_AE_FIXTURES.find((f) => f.name === "foreign currency") as PintAeFixture;
    const out = generate(fx).xml;
    expect(out).toContain("<cbc:TaxCurrencyCode>AED</cbc:TaxCurrencyCode>");
    expect(out).toContain("<cbc:CalculationRate>3.6725</cbc:CalculationRate>");
    // 50 USD VAT x 3.6725 = 183.63 AED; 1050 x 3.6725 = 3856.13 AED
    expect(out).toContain('<cbc:TaxAmount currencyID="AED">183.63</cbc:TaxAmount>');
    expect(out).toContain("<cbc:DocumentDescription>3856.13</cbc:DocumentDescription>");
  });

  it("[PR174] flags a frozen foreign-currency snapshot whose line amounts are not in AED", () => {
    const fx = PINT_AE_FIXTURES.find((f) => f.name === "foreign currency") as PintAeFixture;
    const out = generate(fx).xml;
    expect(frozenEInvoiceLineCurrencyIssue(out)).toBeNull();
    expect(frozenEInvoiceLineCurrencyIssue(xml)).toBeNull();
    const legacy = out.replace(
      /<cac:ItemPriceExtension>[\s\S]*?<\/cac:ItemPriceExtension>/g,
      (block) => block.replaceAll('currencyID="AED"', 'currencyID="USD"')
    );
    expect(frozenEInvoiceLineCurrencyIssue(legacy)).toBe("EINVOICE_SCHEMA_INVALID");
    expect(frozenEInvoiceLineCurrencyIssue("<Invoice><cbc:ID>")).toBe("EINVOICE_SCHEMA_INVALID");
    expect(frozenEInvoiceLineCurrencyIssue("not xml at all")).toBe("EINVOICE_SCHEMA_INVALID");
  });

  it("credit notes are UBL CreditNote documents with reason code and billing reference", () => {
    const cn = PINT_AE_FIXTURES.find((f) => f.name === "credit note") as PintAeFixture;
    const out = generate(cn).xml;
    expect(out).toContain("<CreditNote ");
    expect(out).toContain("<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>");
    expect(out).toContain("<cbc:ResponseCode>DL8.61.1.C</cbc:ResponseCode>");
    expect(out).toContain("<cbc:ID>INV-2027-0001</cbc:ID>");
    expect(out).toContain('<cbc:CreditedQuantity unitCode="EA">1</cbc:CreditedQuantity>');
  });

  it("debit notes reference the original invoice", () => {
    const out = generate(debitNoteFixture).xml;
    expect(out).toContain("<cac:BillingReference>");
    expect(out).toContain("<cbc:InvoiceTypeCode>380</cbc:InvoiceTypeCode>");
  });
});

describe("R07-05 categories come from the stored supply type via classifySupply", () => {
  const expected: Record<string, string[]> = {
    standard: ["S", "S"],
    "zero-rated export": ["Z"],
    exempt: ["E", "S"],
    "out of scope": ["O"],
    "reverse charge": ["AE"],
    "credit note": ["S"],
    "foreign currency": ["S"],
  };
  for (const f of PINT_AE_FIXTURES) {
    it(`${f.name} lines are ${expected[f.name].join(",")}`, () => {
      expect(categories(generate(f).xml)).toEqual(expected[f.name]);
    });
  }

  it("a mixed invoice yields one TaxSubtotal per category with exemption reasons", () => {
    const base = PINT_AE_FIXTURES[0];
    const mixed: PintAeFixture = {
      ...base,
      invoice: {
        ...base.invoice,
        discountType: null,
        discountValue: null,
        discountAmount: 0,
        subtotal: 1600,
        vatAmount: 50,
        total: 1650,
      } as PintAeFixture["invoice"],
      lines: [
        {
          ...base.lines[1],
          description: "Standard",
          unitPrice: 1000,
          vatRate: 0.05,
          vatSupplyType: "standard_rated",
        },
        {
          ...base.lines[1],
          description: "Zero",
          unitPrice: 300,
          vatRate: 0,
          vatSupplyType: "zero_rated",
        },
        {
          ...base.lines[1],
          description: "Exempt",
          unitPrice: 200,
          vatRate: 0,
          vatSupplyType: "exempt",
        },
        {
          ...base.lines[1],
          description: "Out of scope",
          unitPrice: 100,
          vatRate: 0,
          vatSupplyType: "out_of_scope",
        },
      ] as PintAeFixture["lines"],
    };
    const { xml } = generate(mixed);
    const root = parseXml(xml).documentElement as unknown as Element;
    const subs = children(first(root, "cac:TaxTotal") as Element, "cac:TaxSubtotal").map((s) => ({
      id: textAt(s, "cac:TaxCategory/cbc:ID"),
      taxable: textAt(s, "cbc:TaxableAmount"),
      reason: textAt(s, "cac:TaxCategory/cbc:TaxExemptionReasonCode"),
    }));
    expect(subs).toEqual([
      { id: "S", taxable: "1000.00", reason: null },
      { id: "Z", taxable: "300.00", reason: null },
      { id: "E", taxable: "200.00", reason: "VATEX-AE-EX" },
      { id: "O", taxable: "100.00", reason: "VATEX-AE-OOS" },
    ]);
    expect(categories(xml)).toEqual(["S", "Z", "E", "O"]);
    expect(runPintAeRules(xml).filter((f) => f.flag === "fatal")).toEqual([]);
  });
});

describe("the validators reject broken documents (they are not no-ops)", () => {
  it("official schematron and rule list both flag missing seller/buyer cities (ibr-143-ae / ibr-144-ae)", async () => {
    const { xml } = generate(PINT_AE_FIXTURES[0]);
    const broken = xml.replace(/<cbc:CityName>Dubai<\/cbc:CityName>/g, "");
    const sch = await runPintAeSchematron(broken);
    expect(sch.errors.map((e) => e.id).sort()).toEqual(["ibr-143-ae", "ibr-144-ae"]);
    expect(
      runPintAeRules(broken)
        .map((e) => e.id)
        .sort()
    ).toEqual(["ibr-143-ae", "ibr-144-ae"]);
  }, 60_000);

  it("both the official schematron and our rule list catch ibr-128-ae on party addresses", async () => {
    const { xml } = generate(PINT_AE_FIXTURES[0]);
    const broken = xml.replace(
      /<cbc:CountrySubentity>DXB<\/cbc:CountrySubentity>/g,
      "<cbc:CountrySubentity>Dubai</cbc:CountrySubentity>"
    );
    // PINT AE 1.0.5 (2026.11) added ibr-128-ae for seller/buyer addresses (in 2026.5 it only
    // fired on a lower-priority cac:PostalAddress rule); our own rule list catches it too.
    expect((await runPintAeSchematron(broken)).errors.map((e) => e.id)).toContain("ibr-128-ae");
    expect(runPintAeRules(broken).filter((e) => e.id === "ibr-128-ae")).toHaveLength(2);
  }, 60_000);

  it("XSD rejects elements out of UBL order", async () => {
    const { xml } = generate(PINT_AE_FIXTURES[0]);
    const broken = xml
      .replace("<cbc:IssueTime>13:30:00</cbc:IssueTime>", "")
      .replace(
        "<cbc:DueDate>2027-02-14</cbc:DueDate>",
        "<cbc:DueDate>2027-02-14</cbc:DueDate>\n  <cbc:IssueTime>13:30:00</cbc:IssueTime>"
      );
    const r = await validateEInvoiceXml(broken);
    expect(r.xsd.valid).toBe(false);
    expect(r.valid).toBe(false);
  }, 60_000);

  it("a reverse-charge line without GTIN / goods type is refused before generation", () => {
    const rc = PINT_AE_FIXTURES.find((f) => f.name === "reverse charge") as PintAeFixture;
    const issues = validateForEInvoicing(rc.invoice, rc.lines, fixtureCompany, {
      customer: rc.customer,
    });
    expect(issues.map((i) => i.field)).toEqual(["lines[0].gtin", "lines[0].rcmGoodsType"]);
  });

  it("an incomplete company is refused with the PINT AE rule ids", () => {
    const issues = validateForEInvoicing(PINT_AE_FIXTURES[0].invoice, PINT_AE_FIXTURES[0].lines, {
      ...fixtureCompany,
      addressCity: null,
      emirate: null,
      tradeLicenceNo: null,
    } as typeof fixtureCompany);
    expect(issues.map((i) => i.field)).toEqual([
      "company.addressCity",
      "company.emirate",
      "company.tradeLicenceNo",
    ]);
  });
});

describe("PINT AE 1.0.5 (2026.11) deltas in our own layer", () => {
  const rc = () => PINT_AE_FIXTURES.find((f) => f.name === "reverse charge") as PintAeFixture;

  it("accepts the new RCM goods type DL8.48.8.3 (ibr-006-ae / ibr-166-ae) in rules, precheck and schematron", async () => {
    const f = rc();
    const opts = {
      ...f.opts,
      lineExtras: [{ gtin: "06291234567890", rcmGoodsType: "DL8.48.8.3" }],
    };
    expect(
      validateForEInvoicing(f.invoice, f.lines, fixtureCompany, { customer: f.customer, ...opts })
    ).toEqual([]);
    const { xml } = generateEInvoiceXML(f.invoice, f.lines, fixtureCompany, f.customer, opts);
    expect(runPintAeRules(xml).filter((e) => e.flag === "fatal")).toEqual([]);
    expect((await runPintAeSchematron(xml)).errors).toEqual([]);
    const bad = xml.replace("DL8.48.8.3", "DL8.48.8.9");
    expect(runPintAeRules(bad).map((e) => e.id)).toContain("ibr-166-ae");
  }, 60_000);

  it("a reverse-charge document-level allowance carries a VAT rate above zero (aligned-ibrp-ae-06)", async () => {
    const f = rc();
    const invoice = {
      ...f.invoice,
      discountType: "amount",
      discountValue: 1000,
      discountAmount: 1000,
      subtotal: 25000,
      total: 24000,
    } as typeof f.invoice;
    const { xml } = generateEInvoiceXML(invoice, f.lines, fixtureCompany, f.customer, f.opts);
    const root = parseXml(xml).documentElement as unknown as Element;
    const allowance = children(root, "cac:AllowanceCharge")[0];
    expect(textAt(allowance, "cac:TaxCategory/cbc:ID")).toBe("AE");
    expect(textAt(allowance, "cac:TaxCategory/cbc:Percent")).toBe("5.00");
    // The tax breakdown and the lines of a reverse-charge document keep rate 0.
    expect(textAt(root, "cac:TaxTotal/cac:TaxSubtotal/cac:TaxCategory/cbc:Percent")).toBe("0.00");
    expect(runPintAeRules(xml).filter((e) => e.flag === "fatal")).toEqual([]);
    expect((await runPintAeSchematron(xml)).errors.map((e) => e.id)).toEqual([]);
    // The 1.0.4 behaviour (rate 0) is now rejected by the official 1.0.5 schematron.
    const old = xml.replace(
      /(<cac:AllowanceCharge>[\s\S]*?<cbc:Percent>)5\.00(<\/cbc:Percent>)/,
      "$10.00$2"
    );
    expect((await runPintAeSchematron(old)).errors.map((e) => e.id)).toContain(
      "aligned-ibrp-ae-06"
    );
  }, 60_000);

  it("ibr-123-ae allows a type 480 document without line VAT information, others need exactly one", () => {
    const { xml } = generate(PINT_AE_FIXTURES[0]);
    const noVat = xml.replace(
      /<cac:ClassifiedTaxCategory>[\s\S]*?<\/cac:ClassifiedTaxCategory>/g,
      ""
    );
    expect(runPintAeRules(noVat).map((e) => e.id)).toContain("ibr-123-ae");
    const as480 = noVat.replace(
      /<cbc:InvoiceTypeCode>380<\/cbc:InvoiceTypeCode>/,
      "<cbc:InvoiceTypeCode>480</cbc:InvoiceTypeCode>"
    );
    expect(runPintAeRules(as480).map((e) => e.id)).not.toContain("ibr-123-ae");
  });

  it("ibr-198-ae: at most one credit note reason code", () => {
    const f = PINT_AE_FIXTURES.find((x) => x.name === "credit note") as PintAeFixture;
    const { xml } = generate(f);
    expect(runPintAeRules(xml).map((e) => e.id)).not.toContain("ibr-198-ae");
    const dup = xml.replace(
      /(<cac:DiscrepancyResponse>[\s\S]*?<\/cac:DiscrepancyResponse>)/,
      "$1$1"
    );
    expect(runPintAeRules(dup).map((e) => e.id)).toContain("ibr-198-ae");
  });

  it("ibr-128-ae also covers the deliver-to address", () => {
    const { xml } = generate(PINT_AE_FIXTURES[0]);
    const withDelivery = xml.replace(
      "<cac:AccountingSupplierParty>",
      "<cac:Delivery><cac:DeliveryLocation><cac:Address><cbc:StreetName>Dock 1</cbc:StreetName><cbc:CityName>Dubai</cbc:CityName><cbc:CountrySubentity>Dubai</cbc:CountrySubentity><cac:Country><cbc:IdentificationCode>AE</cbc:IdentificationCode></cac:Country></cac:Address></cac:DeliveryLocation></cac:Delivery><cac:AccountingSupplierParty>"
    );
    expect(runPintAeRules(withDelivery).filter((e) => e.id === "ibr-128-ae")).toHaveLength(1);
  });
});

describe("T-195e: our rule layer matches the official 1.0.5 assertions", () => {
  async function both(xml: string) {
    return {
      ours: runPintAeRules(xml)
        .filter((e) => e.flag === "fatal")
        .map((e) => e.id),
      official: (await runPintAeSchematron(xml)).errors.map((e) => e.id),
    };
  }
  const standardXml = () => generate(PINT_AE_FIXTURES[0]).xml;
  /** Rewrites the first invoice line (the one with the 60.00 line allowance is line 1). */
  const lineExt = (xml: string, from: string, to: string) =>
    xml.replace(
      new RegExp(`(<cac:InvoiceLine>[\\s\\S]*?<cbc:LineExtensionAmount[^>]*>)${from}(<)`),
      `$1${to}$2`
    );

  it("ibr-147-ae: a 2-fil difference passes both layers, 3 fails both", async () => {
    const xml = standardXml();
    const ext = textAt(
      children(parseXml(xml).documentElement as unknown as Element, "cac:InvoiceLine")[0],
      "cbc:LineExtensionAmount"
    ) as string;
    const bump = (fils: number) => (Number(ext) + fils / 100).toFixed(2);
    const ok = await both(lineExt(xml, ext, bump(2)));
    expect(ok.ours).not.toContain("ibr-147-ae");
    expect(ok.official).not.toContain("ibr-147-ae");
    const bad = await both(lineExt(xml, ext, bump(3)));
    expect(bad.ours).toContain("ibr-147-ae");
    expect(bad.official).toContain("ibr-147-ae");
  }, 60_000);

  it.each([
    ["missing quantity", /<cbc:InvoicedQuantity[^>]*>[^<]*<\/cbc:InvoicedQuantity>/],
    ["missing price", /<cbc:PriceAmount[^>]*>[^<]*<\/cbc:PriceAmount>/],
    ["missing base quantity", /<cbc:BaseQuantity[^>]*>[^<]*<\/cbc:BaseQuantity>/],
  ])(
    "ibr-147-ae: %s fails both layers",
    async (_n, re) => {
      const bad = await both(standardXml().replace(re, ""));
      expect(bad.ours).toContain("ibr-147-ae");
      expect(bad.official).toContain("ibr-147-ae");
    },
    60_000
  );

  it("ibr-147-ae: base quantity 0 fails both layers", async () => {
    const bad = await both(standardXml().replace(/(<cbc:BaseQuantity[^>]*>)1(<)/, "$10$2"));
    expect(bad.ours).toContain("ibr-147-ae");
    expect(bad.official).toContain("ibr-147-ae");
  }, 60_000);

  it("aligned-ibrp-ae-06/07: a 0.00 rate on a reverse-charge document allowance or charge fails in our layer", async () => {
    const f = PINT_AE_FIXTURES.find((x) => x.name === "reverse charge") as PintAeFixture;
    const invoice = {
      ...f.invoice,
      discountType: "amount",
      discountValue: 1000,
      discountAmount: 1000,
      subtotal: 25000,
      total: 24000,
    } as typeof f.invoice;
    const { xml } = generateEInvoiceXML(invoice, f.lines, fixtureCompany, f.customer, f.opts);
    expect((await both(xml)).ours).toEqual([]);
    const zero = xml.replace(
      /(<cac:AllowanceCharge>[\s\S]*?<cbc:Percent>)5\.00(<\/cbc:Percent>)/,
      "$10.00$2"
    );
    const r06 = await both(zero);
    expect(r06.ours).toContain("aligned-ibrp-ae-06");
    expect(r06.official).toContain("aligned-ibrp-ae-06");
    // ae-07 is the charge twin: flip the indicator on the same document-level entry.
    const asCharge = zero.replace(
      /(<cac:AllowanceCharge>\s*<cbc:ChargeIndicator>)false(<)/,
      "$1true$2"
    );
    const r07 = await both(asCharge);
    expect(r07.ours).toContain("aligned-ibrp-ae-07");
    expect(r07.official).toContain("aligned-ibrp-ae-07");
    // The XSLT compares ChargeIndicator as a boolean, so "0" is false and still hits ae-06.
    const asZero = zero.replace(
      /(<cac:AllowanceCharge>\s*<cbc:ChargeIndicator>)false(<)/,
      (_m, a: string, b: string) => `${a}0${b}`
    );
    const r06b = await both(asZero);
    expect(r06b.ours).toContain("aligned-ibrp-ae-06");
    expect(r06b.official).toContain("aligned-ibrp-ae-06");
  }, 60_000);

  it("a mixed S + AE invoice with a document discount passes both layers", async () => {
    const f = PINT_AE_FIXTURES[0];
    const rc = PINT_AE_FIXTURES.find((x) => x.name === "reverse charge") as PintAeFixture;
    const lines = [f.lines[1], rc.lines[0]];
    const invoice = {
      ...f.invoice,
      reverseCharge: false,
      discountType: "amount",
      discountValue: 100,
      discountAmount: 100,
      subtotal: 25700,
      vatAmount: 40,
      total: 25740,
    } as typeof f.invoice;
    const { xml } = generateEInvoiceXML(invoice, lines, fixtureCompany, f.customer, {
      ...f.opts,
      lineExtras: [{}, ...(rc.opts.lineExtras ?? [])],
    });
    expect(categories(xml).sort()).toEqual(["AE", "S"]);
    expect(await both(xml)).toEqual({ ours: [], official: [] });
  }, 60_000);

  it("a reverse-charge credit note (381) with a discount passes both layers", async () => {
    const cn = PINT_AE_FIXTURES.find((x) => x.name === "credit note") as PintAeFixture;
    const rc = PINT_AE_FIXTURES.find((x) => x.name === "reverse charge") as PintAeFixture;
    const invoice = {
      ...cn.invoice,
      reverseCharge: true,
      discountType: "amount",
      discountValue: 100,
      discountAmount: 100,
      subtotal: -2500,
      vatAmount: 0,
      total: -2400,
    } as typeof cn.invoice;
    const lines = [{ ...rc.lines[0], quantity: -1, unitPrice: 2500 }] as typeof rc.lines;
    const { xml, documentType } = generateEInvoiceXML(invoice, lines, fixtureCompany, cn.customer, {
      ...cn.opts,
      lineExtras: rc.opts.lineExtras,
    });
    expect(documentType).toBe("381");
    expect(categories(xml)).toEqual(["AE"]);
    expect(await both(xml)).toEqual({ ours: [], official: [] });
  }, 60_000);
});
