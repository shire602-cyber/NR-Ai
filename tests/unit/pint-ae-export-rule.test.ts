/**
 * T-724 (N-05 / T-717): one PINT AE export rule. isExportSupply drives the exports transaction
 * flag (BTAE-02), the ibr-152-ae deliver-to address check and the predefined 9900000099 buyer
 * endpoint; the three call sites in einvoice.service.ts must always agree.
 */
import { describe, expect, it, vi } from "vitest";
import { buyerEndpointDefault, generateEInvoiceXML } from "../../server/services/einvoice.service";
import { isExportSupply } from "../../server/services/einvoice/pint-ae-codes";
import { preflightEInvoice } from "../../server/services/einvoice-submit.service";
import { fixtureCompany, PINT_AE_FIXTURES } from "../fixtures/pint-ae/fixtures";

vi.setConfig({ testTimeout: 60000 });

describe("isExportSupply", () => {
  it.each([
    [null, ["Z"], false],
    [undefined, ["Z"], false],
    ["", ["Z"], false],
    ["   ", ["Z"], false],
    ["AE", ["Z"], false],
    ["ae", ["Z"], false],
    ["United Arab Emirates", ["Z"], false],
    ["DE", ["S"], false],
    ["DE", ["Z"], true],
    ["DE", ["S", "Z"], true],
    ["DE", ["E"], false],
    ["DE", [], false],
    ["Germany", ["Z"], true],
    ["ZZZ-nowhere", ["Z"], false],
  ] as const)("country %j with categories %j is export: %s", (country, categories, expected) => {
    expect(isExportSupply(country, categories)).toBe(expected);
  });
});

describe("export rule agreement across the three call sites", () => {
  const exportFx = PINT_AE_FIXTURES.find((f) => f.name === "zero-rated export")!;
  const zLine = exportFx.lines[0];
  const sLine = {
    ...zLine,
    id: "line-standard-service",
    description: "Installation service",
    quantity: 1,
    unitPrice: 1000,
    vatRate: 0.05,
    vatSupplyType: "standard_rated",
  } as typeof zLine;
  const mixedInvoice = { ...exportFx.invoice, subtotal: 5200, vatAmount: 50, total: 5250 };
  const noEndpoint = { ...exportFx.customer, endpointId: null, endpointScheme: null };

  it("mixed S+Z lines to a DE buyer: endpoint default, flag, deliver-to and ibr-152-ae agree", async () => {
    const lines = [sLine, zLine];
    const fallback = buyerEndpointDefault(mixedInvoice, lines, { customer: noEndpoint });
    expect(fallback).toEqual({ kind: "export", endpointId: "9900000099" });

    const ok = await preflightEInvoice(mixedInvoice, lines, fixtureCompany, {
      customer: noEndpoint,
    });
    const xml = ok.built!.xml;
    expect(xml).toMatch(/<cbc:ProfileExecutionID>[01]{7}1<\/cbc:ProfileExecutionID>/);
    expect(xml).toContain('schemeID="0235">9900000099</cbc:EndpointID>');
    expect(xml).toContain("<cac:DeliveryLocation>");
    expect(ok.issues.map((i) => i.code)).not.toContain("EINVOICE_EXPORT_DELIVERY_ADDRESS_REQUIRED");

    const noCity = await preflightEInvoice(mixedInvoice, lines, fixtureCompany, {
      customer: { ...noEndpoint, city: null },
    });
    expect(noCity.issues.map((i) => i.code)).toContain("EINVOICE_EXPORT_DELIVERY_ADDRESS_REQUIRED");
  });

  it("only S lines to a DE buyer: none of the export behaviours apply", async () => {
    const sOnlyInvoice = { ...exportFx.invoice, subtotal: 1000, vatAmount: 50, total: 1050 };
    const lines = [sLine];
    expect(buyerEndpointDefault(sOnlyInvoice, lines, { customer: noEndpoint })).toBeNull();

    const checked = await preflightEInvoice(sOnlyInvoice, lines, fixtureCompany, {
      customer: { ...noEndpoint, city: null },
    });
    const codes = checked.issues.map((i) => i.code);
    expect(codes).not.toContain("EINVOICE_EXPORT_DELIVERY_ADDRESS_REQUIRED");
    expect(codes).toContain("EINVOICE_BUYER_ENDPOINT_MISSING");
    // preflight withholds the XML when there are issues: build it directly.
    const xml = generateEInvoiceXML(sOnlyInvoice, lines, fixtureCompany, noEndpoint).xml;
    expect(xml).toMatch(/<cbc:ProfileExecutionID>[01]{7}0<\/cbc:ProfileExecutionID>/);
    expect(xml).not.toContain("<cac:DeliveryLocation>");
    expect(xml).not.toContain("9900000099");
  });

  it("an unresolvable buyer country is not treated as an export anywhere", async () => {
    const customer = { ...noEndpoint, country: "ZZZ-nowhere" };
    expect(buyerEndpointDefault(exportFx.invoice, exportFx.lines, { customer })).toBeNull();
    const checked = await preflightEInvoice(exportFx.invoice, exportFx.lines, fixtureCompany, {
      customer: { ...customer, city: null },
    });
    const codes = checked.issues.map((i) => i.code);
    expect(codes).toContain("EINVOICE_BUYER_COUNTRY_UNRESOLVED");
    expect(codes).not.toContain("EINVOICE_EXPORT_DELIVERY_ADDRESS_REQUIRED");
    const xml = generateEInvoiceXML(exportFx.invoice, exportFx.lines, fixtureCompany, customer).xml;
    expect(xml).toMatch(/<cbc:ProfileExecutionID>[01]{7}0<\/cbc:ProfileExecutionID>/);
    expect(xml).not.toContain("<cac:DeliveryLocation>");
    expect(xml).not.toContain("9900000099");
  });
});
