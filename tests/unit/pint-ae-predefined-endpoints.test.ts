/**
 * T-200 (Codex #500): the predefined PINT AE buyer endpoints 0235:9900000098 (domestic buyer
 * without a TRN) and 0235:9900000099 (export). The bundled 1.0.5 schematron already exempts
 * both values (ibr-101, ibr-180, ibr-183); the app guard must not be stricter than the rules.
 */
import { describe, expect, it } from "vitest";
import { preflightEInvoice } from "../../server/services/einvoice-submit.service";
import { validateEInvoiceXml } from "../../server/services/einvoice/validate";
import { fixtureCompany, PINT_AE_FIXTURES, uaeBuyer } from "../fixtures/pint-ae/fixtures";

const standard = PINT_AE_FIXTURES.find((f) => f.name === "standard")!;
const exportFx = PINT_AE_FIXTURES.find((f) => f.name === "zero-rated export")!;

type Customer = Record<string, unknown> & { name: string };

const exportCustomer: Customer = {
  ...exportFx.customer,
  endpointId: "9900000099",
  endpointScheme: "0235",
};
const domesticCustomer: Customer = {
  ...uaeBuyer,
  trn: null,
  endpointId: "9900000098",
  endpointScheme: "0235",
};
const domesticInvoice = { ...standard.invoice, customerTrn: null };

const run = (fx: typeof standard, customer: Customer, invoice = fx.invoice) =>
  preflightEInvoice(invoice, fx.lines, fixtureCompany, { customer });

const codes = (c: Awaited<ReturnType<typeof run>>) => c.issues.map((i) => i.code);

import { vi } from "vitest";
vi.setConfig({ testTimeout: 60000 });

describe("predefined PINT AE buyer endpoints", () => {
  it("accepts 0235:9900000099 on an export and the bundled schematron agrees", async () => {
    const checked = await run(exportFx, exportCustomer);
    expect(checked.issues).toEqual([]);
    const xml = checked.built!.xml;
    // BTAE-02 exports flag (8th position) and the ibr-152-ae deliver-to address.
    expect(xml).toMatch(/<cbc:ProfileExecutionID>[01]{7}1<\/cbc:ProfileExecutionID>/);
    expect(xml).toMatch(/<cac:Delivery>[\s\S]*<cac:DeliveryLocation>[\s\S]*<cbc:CityName>/);
    expect(xml).toContain('schemeID="0235">9900000099</cbc:EndpointID>');
    const v = await validateEInvoiceXml(checked.built!.xml);
    expect(v.schematron.available).toBe(true);
    expect(v.schematron.errors).toEqual([]);
    expect(v.valid).toBe(true);
  });

  it("accepts 0235:9900000098 on a domestic buyer without a TRN and the schematron agrees", async () => {
    const checked = await run(standard, domesticCustomer, domesticInvoice);
    expect(checked.issues).toEqual([]);
    const xml = checked.built!.xml;
    // ibr-135-ae: the buyer identifier (IBT-046) carries the legal registration number.
    expect(xml).toMatch(/<cac:PartyIdentification>\s*<cbc:ID>DIC-998877<\/cbc:ID>/);
    expect(xml).toMatch(/<cbc:ProfileExecutionID>[01]{7}0<\/cbc:ProfileExecutionID>/);
    const v = await validateEInvoiceXml(checked.built!.xml);
    expect(v.schematron.errors).toEqual([]);
    expect(v.valid).toBe(true);
  });

  it("rejects other 99-prefixed values and a predefined value used in the wrong context", async () => {
    const unknown = await run(exportFx, { ...exportCustomer, endpointId: "9900000097" });
    expect(codes(unknown)).toContain("EINVOICE_BUYER_ENDPOINT_INVALID");
    const exportWith98 = await run(exportFx, { ...exportCustomer, endpointId: "9900000098" });
    expect(codes(exportWith98)).toContain("EINVOICE_BUYER_ENDPOINT_INVALID");
    const domesticWith99 = await run(
      standard,
      { ...domesticCustomer, endpointId: "9900000099" },
      domesticInvoice
    );
    expect(codes(domesticWith99)).toContain("EINVOICE_BUYER_ENDPOINT_INVALID");
    const domesticWithTrn = await run(standard, { ...domesticCustomer, trn: uaeBuyer.trn });
    expect(codes(domesticWithTrn)).toContain("EINVOICE_BUYER_ENDPOINT_INVALID");
  });

  it("still enforces the TIN/TRN match for an onboarded buyer", async () => {
    const checked = await run(standard, { ...uaeBuyer, endpointId: "1999999999" });
    expect(codes(checked)).toContain("EINVOICE_BUYER_ENDPOINT_MISMATCH");
  });

  it("requires a buyer identifier for 9900000098 (ibr-135-ae)", async () => {
    const checked = await run(
      standard,
      { ...domesticCustomer, legalId: null, legalIdType: null },
      domesticInvoice
    );
    expect(codes(checked)).toContain("EINVOICE_BUYER_IDENTIFIER_REQUIRED");
  });

  it("rejects 9900000098 on a reverse-charge invoice (ibr-103-ae)", async () => {
    const rc = PINT_AE_FIXTURES.find((f) => f.name === "reverse charge")!;
    const checked = await preflightEInvoice(
      { ...rc.invoice, customerTrn: null },
      rc.lines,
      fixtureCompany,
      { customer: domesticCustomer, lineExtras: rc.opts?.lineExtras }
    );
    expect(codes(checked)).toContain("EINVOICE_REVERSE_CHARGE_BUYER_TRN_REQUIRED");
  });

  it("rejects 9900000099 for a non-UAE-address buyer that holds a UAE TRN", async () => {
    const checked = await run(exportFx, { ...exportCustomer, trn: uaeBuyer.trn });
    expect(codes(checked)).toContain("EINVOICE_BUYER_ENDPOINT_INVALID");
  });

  it("names the delivery-address fix for any export missing the city (ibr-152-ae)", async () => {
    const checked = await run(exportFx, {
      ...exportFx.customer,
      endpointId: "DE123456789",
      endpointScheme: "9930",
      city: null,
    });
    expect(codes(checked)).toContain("EINVOICE_EXPORT_DELIVERY_ADDRESS_REQUIRED");
  });

  it("requires the export deliver-to address for 9900000099 (ibr-152-ae)", async () => {
    const checked = await run(exportFx, { ...exportCustomer, city: null });
    expect(codes(checked)).toContain("EINVOICE_EXPORT_DELIVERY_ADDRESS_REQUIRED");
  });

  it("names the two allowed values when the buyer has neither endpoint nor TRN", async () => {
    const checked = await run(
      standard,
      { ...uaeBuyer, trn: null, endpointId: null, country: null },
      domesticInvoice
    );
    const issue = checked.issues.find((i) => i.field === "customer.endpointId")!;
    expect(issue.message).toContain("9900000098");
    expect(issue.message).toContain("9900000099");
  });
});
