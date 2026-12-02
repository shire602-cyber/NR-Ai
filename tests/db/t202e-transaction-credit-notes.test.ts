/**
 * T-202e (codex #501 disclosed agent, #502 free trade zone): the e-invoice transaction details set
 * on an invoice are carried onto its credit note and debit note, so their XML keeps the
 * BuyerCustomerParty / SellerSupplierParty the schematron requires (ibr-007-ae, ibr-137-ae). The
 * full flow runs through the real app: issue, PUT details, generate, validate, credit note.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

const SELLER_TRN = "100123456700003";
const PRINCIPAL_TRN = "100555555500003";

const compact = (xml: string) => xml.replace(/>\s+</g, "><");

async function setup() {
  const tenant = await h.createTenant({
    companyColumns: {
      trn_vat_number: SELLER_TRN,
      legal_name: "Pearl Trading L.L.C.",
      address_street: "Office 1204, Al Saqr Tower",
      address_city: "Dubai",
      address_country: "AE",
      emirate: "dubai",
      trade_licence_no: "CN-1234567",
      trade_licence_authority: "Dubai Department of Economy and Tourism",
    },
  });
  const base = `/api/companies/${tenant.company.id}`;
  const buyer = await tenant.as.post(`${base}/customer-contacts`, {
    name: "Acme Gulf FZ-LLC",
    trnNumber: "100765432100003",
    address: "Building 7, Dubai Internet City",
    city: "Dubai",
    emirate: "dubai",
    country: "AE",
  });
  expect(buyer.status, buyer.text).toBeLessThan(300);
  const invoice = await tenant.as.post(`${base}/invoices`, {
    customerName: "Acme Gulf FZ-LLC",
    customerTrn: "100765432100003",
    contactId: buyer.body.id,
    paymentTerms: "net30",
    date: dubaiToday(),
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 100, vatRate: 5 }],
  });
  expect(invoice.status, invoice.text).toBe(200);
  const issued = await tenant.as.patch(`/api/invoices/${invoice.body.id}/status`, {
    status: "sent",
  });
  expect(issued.status, issued.text).toBe(200);
  const id = invoice.body.id as string;
  return { tenant, base, id, url: `/api/invoices/${id}/einvoice` };
}

async function generate(tenant: Tenant, id: string) {
  const generated = await tenant.as.post(`/api/invoices/${id}/generate-einvoice`, {});
  expect(generated.status, generated.text).toBe(200);
  const xml = await tenant.as.get(`/api/invoices/${id}/einvoice-xml`);
  expect(xml.status, xml.text).toBe(200);
  return compact(xml.text);
}

/** Preflight issues from the route plus the official schematron on the stored XML. */
async function expectClean(tenant: Tenant, id: string, xml: string) {
  const checked = await tenant.as.get(`/api/invoices/${id}/einvoice/validate`);
  expect(checked.status, checked.text).toBe(200);
  expect(checked.body.issues).toEqual([]);
  const { validateEInvoiceXml } = await import("../../server/services/einvoice/validate");
  const v = await validateEInvoiceXml(xml);
  expect(v.schematron.available).toBe(true);
  expect(v.schematron.errors).toEqual([]);
  expect(v.valid).toBe(true);
}

describe("T-202e e-invoice transaction details on credit notes", () => {
  it("a free trade zone invoice and its credit note both carry the beneficiary and validate clean", async () => {
    const { tenant, base, id, url } = await setup();
    const saved = await tenant.as.put(`${url}/transaction`, {
      freeTradeZone: true,
      beneficiaryId: "FTZ-BEN-0042",
    });
    expect(saved.status, saved.text).toBe(200);
    const invoiceXml = await generate(tenant, id);
    expect(invoiceXml).toContain("<cac:BuyerCustomerParty>");
    await expectClean(tenant, id, invoiceXml);

    const cn = await tenant.as.post(`${base}/invoices/${id}/credit-note`, {});
    expect(cn.status, cn.text).toBe(201);
    // Before T-202e this column was null and the credit note XML failed ibr-007-ae.
    const [row] = await h.sql<{ einvoice_transaction: unknown }>(
      "SELECT einvoice_transaction FROM invoices WHERE id = $1",
      [cn.body.id]
    );
    expect(row.einvoice_transaction).toEqual({
      freeTradeZone: true,
      beneficiaryId: "FTZ-BEN-0042",
    });

    const cnXml = await generate(tenant, cn.body.id);
    expect(cnXml).toContain("<cbc:CreditNoteTypeCode>381</cbc:CreditNoteTypeCode>");
    expect(cnXml).toContain(
      "<cac:BuyerCustomerParty><cac:Party><cac:PartyIdentification><cbc:ID>FTZ-BEN-0042</cbc:ID>"
    );
    await expectClean(tenant, cn.body.id, cnXml);
  });

  it("a disclosed agent invoice and its credit note both carry the principal and validate clean", async () => {
    const { tenant, base, id, url } = await setup();
    const saved = await tenant.as.put(`${url}/transaction`, {
      disclosedAgent: true,
      principalId: PRINCIPAL_TRN,
    });
    expect(saved.status, saved.text).toBe(200);
    const invoiceXml = await generate(tenant, id);
    expect(invoiceXml).toContain("<cac:SellerSupplierParty>");
    await expectClean(tenant, id, invoiceXml);

    const cn = await tenant.as.post(`${base}/invoices/${id}/credit-note`, {});
    expect(cn.status, cn.text).toBe(201);
    const [row] = await h.sql<{ einvoice_transaction: unknown }>(
      "SELECT einvoice_transaction FROM invoices WHERE id = $1",
      [cn.body.id]
    );
    expect(row.einvoice_transaction).toEqual({
      disclosedAgent: true,
      principalId: PRINCIPAL_TRN,
    });

    const cnXml = await generate(tenant, cn.body.id);
    expect(cnXml).toContain(
      `<cac:SellerSupplierParty><cac:Party><cac:PartyIdentification><cbc:ID>${PRINCIPAL_TRN}</cbc:ID>`
    );
    await expectClean(tenant, cn.body.id, cnXml);
  });

  it("a debit note also carries the details", async () => {
    const { tenant, base, id, url } = await setup();
    const saved = await tenant.as.put(`${url}/transaction`, {
      freeTradeZone: true,
      beneficiaryId: "FTZ-BEN-0042",
    });
    expect(saved.status, saved.text).toBe(200);
    const dn = await tenant.as.post(`${base}/invoices/${id}/debit-note`, {
      reason: "Extra work",
      lines: [{ description: "Extra hours", quantity: 1, unitPrice: 50, vatRate: 5 }],
    });
    expect(dn.status, dn.text).toBeLessThan(300);
    const [row] = await h.sql<{ einvoice_transaction: unknown }>(
      "SELECT einvoice_transaction FROM invoices WHERE original_invoice_id = $1 AND invoice_type = 'debit_note'",
      [id]
    );
    expect(row.einvoice_transaction).toEqual({
      freeTradeZone: true,
      beneficiaryId: "FTZ-BEN-0042",
    });
  });

  it("an invoice with no details gives a credit note with no details", async () => {
    const { tenant, base, id } = await setup();
    const cn = await tenant.as.post(`${base}/invoices/${id}/credit-note`, {});
    expect(cn.status, cn.text).toBe(201);
    const [row] = await h.sql<{ einvoice_transaction: unknown }>(
      "SELECT einvoice_transaction FROM invoices WHERE id = $1",
      [cn.body.id]
    );
    expect(row.einvoice_transaction).toBeNull();
  });

  it("refuses the seller's own TRN as the principal with PRINCIPAL_SAME_AS_SELLER (#501)", async () => {
    const { tenant, url } = await setup();
    const same = await tenant.as.put(`${url}/transaction`, {
      disclosedAgent: true,
      principalId: SELLER_TRN,
    });
    expect(same.status, same.text).toBe(200);
    const bad = await tenant.as.get(`${url}/validate`);
    expect(bad.status, bad.text).toBe(200);
    expect(bad.body.issues.map((i: { code: string }) => i.code)).toEqual([
      "EINVOICE_PRINCIPAL_SAME_AS_SELLER",
    ]);
  });

  // T-236 follow-ups.
  it("a debit note's XML carries the details and validates clean (ibr-007-ae, ibr-137-ae)", async () => {
    const { tenant, base, id, url } = await setup();
    const saved = await tenant.as.put(`${url}/transaction`, {
      freeTradeZone: true,
      beneficiaryId: "FTZ-BEN-0042",
    });
    expect(saved.status, saved.text).toBe(200);
    const dn = await tenant.as.post(`${base}/invoices/${id}/debit-note`, {
      reason: "Extra work",
      lines: [{ description: "Extra hours", quantity: 1, unitPrice: 50, vatRate: 5 }],
    });
    expect(dn.status, dn.text).toBeLessThan(300);
    const dnId = (dn.body.id ?? dn.body.debitNote?.id) as string;
    expect(dnId).toBeTruthy();
    const dnXml = await generate(tenant, dnId);
    expect(dnXml).toContain(
      "<cac:BuyerCustomerParty><cac:Party><cac:PartyIdentification><cbc:ID>FTZ-BEN-0042</cbc:ID>"
    );
    await expectClean(tenant, dnId, dnXml);
  });

  it("T-236: a draft credit note made before the details were set takes them when issued", async () => {
    const { tenant, base, id, url } = await setup();
    const draft = await tenant.as.post(`${base}/credit-notes`, { invoiceId: id });
    expect(draft.status, draft.text).toBe(201);
    const cnId = draft.body.id as string;
    const read = () =>
      h.sql<{ einvoice_transaction: unknown; status: string }>(
        "SELECT einvoice_transaction, status FROM invoices WHERE id = $1",
        [cnId]
      );
    expect((await read())[0].einvoice_transaction).toBeNull();

    const saved = await tenant.as.put(`${url}/transaction`, {
      freeTradeZone: true,
      beneficiaryId: "FTZ-BEN-0042",
    });
    expect(saved.status, saved.text).toBe(200);
    const issued = await tenant.as.post(`/api/credit-notes/${cnId}/issue`, {});
    expect(issued.status, issued.text).toBeLessThan(300);
    const [row] = await read();
    expect(row.status).toBe("sent");
    expect(row.einvoice_transaction).toEqual({
      freeTradeZone: true,
      beneficiaryId: "FTZ-BEN-0042",
    });
    const cnXml = await generate(tenant, cnId);
    await expectClean(tenant, cnId, cnXml);
  });

  it("T-236: issuing never overwrites a value the draft note already holds", async () => {
    const { tenant, base, id, url } = await setup();
    const draft = await tenant.as.post(`${base}/credit-notes`, { invoiceId: id });
    expect(draft.status, draft.text).toBe(201);
    const cnId = draft.body.id as string;
    const own = await tenant.as.put(`/api/invoices/${cnId}/einvoice/transaction`, {
      freeTradeZone: true,
      beneficiaryId: "FTZ-OWN-0001",
    });
    expect(own.status, own.text).toBe(200);
    const orig = await tenant.as.put(`${url}/transaction`, {
      freeTradeZone: true,
      beneficiaryId: "FTZ-BEN-0042",
    });
    expect(orig.status, orig.text).toBe(200);
    const issued = await tenant.as.post(`/api/credit-notes/${cnId}/issue`, {});
    expect(issued.status, issued.text).toBeLessThan(300);
    const [row] = await h.sql<{ einvoice_transaction: unknown }>(
      "SELECT einvoice_transaction FROM invoices WHERE id = $1",
      [cnId]
    );
    expect(row.einvoice_transaction).toEqual({
      freeTradeZone: true,
      beneficiaryId: "FTZ-OWN-0001",
    });
  });

  it("T-236: PUT transaction on a credit note returns 200 and stores the new value", async () => {
    const { tenant, base, id, url } = await setup();
    const saved = await tenant.as.put(`${url}/transaction`, {
      freeTradeZone: true,
      beneficiaryId: "FTZ-BEN-0042",
    });
    expect(saved.status, saved.text).toBe(200);
    const cn = await tenant.as.post(`${base}/invoices/${id}/credit-note`, {});
    expect(cn.status, cn.text).toBe(201);
    const put = await tenant.as.put(`/api/invoices/${cn.body.id}/einvoice/transaction`, {
      freeTradeZone: true,
      beneficiaryId: "FTZ-NEW-0099",
    });
    expect(put.status, put.text).toBe(200);
    expect(put.body.transaction).toEqual({ freeTradeZone: true, beneficiaryId: "FTZ-NEW-0099" });
    const [row] = await h.sql<{ einvoice_transaction: unknown }>(
      "SELECT einvoice_transaction FROM invoices WHERE id = $1",
      [cn.body.id]
    );
    expect(row.einvoice_transaction).toEqual({
      freeTradeZone: true,
      beneficiaryId: "FTZ-NEW-0099",
    });
  });
});
