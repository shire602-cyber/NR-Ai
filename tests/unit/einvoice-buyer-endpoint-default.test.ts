/**
 * T-717 (owner decision N-05): a buyer with no TRN and no Peppol endpoint is sent with the PINT AE
 * predefined 0235 address instead of raising EINVOICE_BUYER_ENDPOINT_MISSING.
 * 9900000099 only for an export (foreign buyer, zero-rated line); 9900000098 only for a UAE buyer.
 * An unknown country or a foreign buyer on a standard-rated supply is never guessed.
 */
import { describe, expect, it, vi } from "vitest";
import {
  BUYER_ENDPOINT_MISSING,
  buyerEndpointDefault,
  generateEInvoiceXML,
  validateForEInvoicing,
} from "../../server/services/einvoice.service";
import { first, parseXml, textAt } from "../../server/services/einvoice/dom";
import {
  PINT_AE_FIXTURES,
  fixtureCompany,
  foreignBuyer,
  uaeBuyer,
} from "../fixtures/pint-ae/fixtures";

vi.setConfig({ testTimeout: 60000 });

const standard = PINT_AE_FIXTURES.find((f) => f.name === "standard")!;
const exportFx = PINT_AE_FIXTURES.find((f) => f.name === "zero-rated export")!;

const noEndpoint = { endpointId: null, endpointScheme: null };

function buyerEndpoint(
  fx: typeof standard,
  customer: Record<string, unknown> & { name: string },
  invoiceOverrides: Record<string, unknown> = {}
) {
  const xml = generateEInvoiceXML(
    { ...fx.invoice, ...invoiceOverrides } as never,
    fx.lines,
    fixtureCompany,
    customer,
    fx.opts
  ).xml;
  const root = parseXml(xml).documentElement as unknown as Element;
  const party = first(root, "cac:AccountingCustomerParty/cac:Party") as Element;
  return {
    scheme: first(party, "cbc:EndpointID")?.getAttribute("schemeID") ?? null,
    value: textAt(party, "cbc:EndpointID"),
  };
}

const issuesFor = (
  fx: typeof standard,
  customer: Record<string, unknown>,
  invoiceOverrides: Record<string, unknown> = {}
) =>
  validateForEInvoicing({ ...fx.invoice, ...invoiceOverrides } as never, fx.lines, fixtureCompany, {
    customer,
  });

const ctxFor = (fx: typeof standard, customer: Record<string, unknown>) => ({ customer });

describe("T-717 default buyer endpoint", () => {
  it("foreign buyer, zero-rated, no TRN: 0235 / 9900000099", () => {
    const customer = { ...foreignBuyer, ...noEndpoint };
    expect(buyerEndpoint(exportFx, customer)).toEqual({ scheme: "0235", value: "9900000099" });
    expect(issuesFor(exportFx, customer)).toEqual([]);
    expect(
      buyerEndpointDefault(exportFx.invoice, exportFx.lines, ctxFor(exportFx, customer))
    ).toEqual({ kind: "export", endpointId: "9900000099" });
  });

  it("UAE buyer, no TRN: 0235 / 9900000098 (buyer identifier still required)", () => {
    const customer = { ...uaeBuyer, trn: null, ...noEndpoint };
    expect(buyerEndpoint(standard, customer, { customerTrn: null })).toEqual({
      scheme: "0235",
      value: "9900000098",
    });
    expect(issuesFor(standard, customer, { customerTrn: null })).toEqual([]);
    expect(
      buyerEndpointDefault(
        { ...standard.invoice, customerTrn: null } as never,
        standard.lines,
        ctxFor(standard, customer)
      )?.kind
    ).toBe("domestic");
    const noLegalId = { ...customer, legalId: null, legalIdType: null };
    expect(issuesFor(standard, noLegalId, { customerTrn: null }).map((i) => i.code)).toEqual([
      "EINVOICE_BUYER_IDENTIFIER_REQUIRED",
    ]);
  });

  it("buyer with a TRN: unchanged (endpoint comes from the TRN, no default)", () => {
    const customer = { ...uaeBuyer, ...noEndpoint };
    expect(buyerEndpoint(standard, customer)).toEqual({ scheme: "0235", value: "1007654321" });
    expect(buyerEndpointDefault(standard.invoice, standard.lines, ctxFor(standard, customer))).toBe(
      null
    );
  });

  it("user-entered endpoint: unchanged", () => {
    expect(buyerEndpoint(exportFx, foreignBuyer)).toEqual({ scheme: "9930", value: "DE123456789" });
    expect(
      buyerEndpointDefault(exportFx.invoice, exportFx.lines, ctxFor(exportFx, foreignBuyer))
    ).toBe(null);
    const own = { ...uaeBuyer, trn: null, endpointId: "1999999999", endpointScheme: "0235" };
    expect(buyerEndpoint(standard, own, { customerTrn: null }).value).toBe("1999999999");
  });

  it("foreign buyer on a standard-rated supply stays an error and no endpoint is written", () => {
    const customer = { ...foreignBuyer, ...noEndpoint };
    const issues = issuesFor(standard, customer, { customerTrn: null });
    expect(issues.map((i) => i.code)).toContain(BUYER_ENDPOINT_MISSING);
    expect(buyerEndpoint(standard, customer, { customerTrn: null }).value).toBeNull();
  });

  it("unknown or unrecognised country stays an error", () => {
    for (const country of [null, "", "Atlantis"]) {
      const customer = { ...foreignBuyer, ...noEndpoint, country };
      expect(issuesFor(exportFx, customer).map((i) => i.code)).toContain(BUYER_ENDPOINT_MISSING);
      expect(
        buyerEndpointDefault(exportFx.invoice, exportFx.lines, ctxFor(exportFx, customer))
      ).toBe(null);
    }
    expect(
      issuesFor(
        standard,
        { ...uaeBuyer, trn: null, ...noEndpoint, country: null },
        {
          customerTrn: null,
        }
      ).map((i) => i.code)
    ).toContain(BUYER_ENDPOINT_MISSING);
  });
});
