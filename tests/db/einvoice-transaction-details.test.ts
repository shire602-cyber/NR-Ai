/**
 * T-202c (codex #501 disclosed agent, #502 free trade zone): PUT /api/invoices/:id/einvoice/transaction
 * stores the PINT AE transaction flags on the invoice and loadEInvoiceContext feeds them to the
 * generator, through the real app.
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
  const draft = {
    customerName: "Acme Gulf FZ-LLC",
    customerTrn: "100765432100003",
    contactId: buyer.body.id,
    paymentTerms: "net30",
    date: dubaiToday(),
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 100, vatRate: 5 }],
  };
  const invoice = await tenant.as.post(`${base}/invoices`, draft);
  expect(invoice.status, invoice.text).toBe(200);
  const issued = await tenant.as.patch(`/api/invoices/${invoice.body.id}/status`, {
    status: "sent",
  });
  expect(issued.status, issued.text).toBe(200);
  const id = invoice.body.id as string;
  return { tenant, base, draft, id, url: `/api/invoices/${id}/einvoice` };
}

async function generate(tenant: Tenant, id: string) {
  const generated = await tenant.as.post(`/api/invoices/${id}/generate-einvoice`, {});
  expect(generated.status, generated.text).toBe(200);
  const xml = await tenant.as.get(`/api/invoices/${id}/einvoice-xml`);
  expect(xml.status, xml.text).toBe(200);
  return compact(xml.text);
}

describe("T-202c e-invoice transaction details route", () => {
  it("free trade zone details clear the ibr-007 issue and the XML carries BuyerCustomerParty", async () => {
    const { tenant, id, url } = await setup();
    const plain = await generate(tenant, id);
    expect(plain).not.toContain("BuyerCustomerParty");

    // Flag without the Beneficiary ID: a friendly preflight issue, never a raw ibr-007 failure.
    const flagOnly = await tenant.as.put(`${url}/transaction`, { freeTradeZone: true });
    expect(flagOnly.status, flagOnly.text).toBe(200);
    const missing = await tenant.as.get(`${url}/validate`);
    expect(missing.body.issues).toContainEqual(
      expect.objectContaining({ code: "EINVOICE_BENEFICIARY_REQUIRED" })
    );

    const saved = await tenant.as.put(`${url}/transaction`, {
      freeTradeZone: true,
      beneficiaryId: "  FTZ-BEN-0042 ",
    });
    expect(saved.status, saved.text).toBe(200);
    expect(saved.body.transaction).toEqual({ freeTradeZone: true, beneficiaryId: "FTZ-BEN-0042" });
    const checked = await tenant.as.get(`${url}/validate`);
    expect(checked.status, checked.text).toBe(200);
    expect(JSON.stringify(checked.body)).not.toContain("ibr-007");
    expect(checked.body.issues).not.toContainEqual(
      expect.objectContaining({ code: "EINVOICE_BENEFICIARY_REQUIRED" })
    );

    const xml = await generate(tenant, id);
    expect(xml).toContain("<cac:BuyerCustomerParty>");
    expect(xml).toContain("FTZ-BEN-0042");
    expect(xml).not.toContain("SellerSupplierParty");

    const audit = await h.sql<{ details: string }>(
      "SELECT details FROM audit_logs WHERE company_id = $1 AND resource_id = $2 AND action = 'einvoice.transaction_updated' ORDER BY created_at",
      [tenant.company.id, id]
    );
    expect(audit).toHaveLength(2);
    expect(JSON.parse(audit[1].details)).toMatchObject({
      before: { freeTradeZone: true },
      after: { freeTradeZone: true, beneficiaryId: "FTZ-BEN-0042" },
    });
  });

  it("a disclosed agent principal equal to the seller TRN gives PRINCIPAL_SAME_AS_SELLER", async () => {
    const { tenant, id, url } = await setup();
    const same = await tenant.as.put(`${url}/transaction`, {
      disclosedAgent: true,
      principalId: SELLER_TRN,
    });
    expect(same.status, same.text).toBe(200);
    const bad = await tenant.as.get(`${url}/validate`);
    expect(bad.body.issues).toContainEqual(
      expect.objectContaining({ code: "EINVOICE_PRINCIPAL_SAME_AS_SELLER" })
    );
    // The friendly preflight issue is the only finding: no raw schematron failure.
    expect(bad.body.issues.map((i: { code: string }) => i.code)).toEqual([
      "EINVOICE_PRINCIPAL_SAME_AS_SELLER",
    ]);

    const ok = await tenant.as.put(`${url}/transaction`, {
      disclosedAgent: true,
      principalId: PRINCIPAL_TRN,
    });
    expect(ok.status, ok.text).toBe(200);
    const xml = await generate(tenant, id);
    expect(xml).toContain("<cac:SellerSupplierParty>");
    expect(xml).toContain(PRINCIPAL_TRN);
  });

  it("a disclosed agent invoice with no valid seller TRN gets a friendly supplier TRN issue", async () => {
    const { tenant, url } = await setup();
    await h.sql("UPDATE companies SET trn_vat_number = NULL WHERE id = $1", [tenant.company.id]);
    const saved = await tenant.as.put(`${url}/transaction`, {
      disclosedAgent: true,
      principalId: PRINCIPAL_TRN,
    });
    expect(saved.status, saved.text).toBe(200);
    const checked = await tenant.as.get(`${url}/validate`);
    expect(checked.body.issues).toContainEqual(
      expect.objectContaining({ code: "EINVOICE_SUPPLIER_TRN_REQUIRED" })
    );
  });

  it.each([
    ["a beneficiary id without the free trade zone flag", { beneficiaryId: "FTZ-1" }],
    ["a beneficiary id with the flag off", { freeTradeZone: false, beneficiaryId: "FTZ-1" }],
    ["a principal id without the disclosed agent flag", { principalId: PRINCIPAL_TRN }],
    ["an unknown key", { freeTradeZone: true, companyId: "x" }],
    ["a blank beneficiary id", { freeTradeZone: true, beneficiaryId: "   " }],
    ["an over-long principal id", { disclosedAgent: true, principalId: "1".repeat(33) }],
  ])("refuses %s with 400", async (_name, body) => {
    const { tenant, id, url } = await setup();
    const res = await tenant.as.put(`${url}/transaction`, body);
    expect(res.status, res.text).toBe(400);
    const [row] = await h.sql("SELECT einvoice_transaction FROM invoices WHERE id = $1", [id]);
    expect(row.einvoice_transaction).toBeNull();
  });

  it("answers 404 for another company's invoice and 403 for a role without documents.write", async () => {
    const { tenant, id, url } = await setup();
    const stranger = await h.createSecondTenant();
    const foreign = await stranger.as.put(`${url}/transaction`, { freeTradeZone: true });
    expect(foreign.status, foreign.text).toBe(404);

    const viewer = await h.createSecondTenant();
    await h.sql("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')", [
      tenant.company.id,
      viewer.user.id,
    ]);
    const denied = await viewer.as.put(`${url}/transaction`, { freeTradeZone: true });
    expect(denied.status, denied.text).toBe(403);
    const [row] = await h.sql("SELECT einvoice_transaction FROM invoices WHERE id = $1", [id]);
    expect(row.einvoice_transaction).toBeNull();
  });

  it("a changed value clears the stored XML, hash and document validation; the same value keeps them", async () => {
    const { tenant, id, url } = await setup();
    await generate(tenant, id);
    const stored = async () => {
      const [inv] = await h.sql<{ x: string | null; hash: string | null; status: string | null }>(
        "SELECT einvoice_xml AS x, einvoice_hash AS hash, einvoice_status AS status FROM invoices WHERE id = $1",
        [id]
      );
      const [doc] = await h.sql<{ xml_hash: string | null; validation: unknown }>(
        "SELECT xml_hash, validation FROM einvoice_documents WHERE invoice_id = $1",
        [id]
      );
      return { inv, doc };
    };
    const before = await stored();
    expect(before.inv.x).toBeTruthy();
    expect(before.doc.validation).toBeTruthy();

    // Nothing set and an empty body is not a change.
    expect((await tenant.as.put(`${url}/transaction`, {})).status).toBe(200);
    expect((await stored()).inv.x).toBe(before.inv.x);

    const changed = await tenant.as.put(`${url}/transaction`, {
      freeTradeZone: true,
      beneficiaryId: "FTZ-9",
    });
    expect(changed.status, changed.text).toBe(200);
    const after = await stored();
    expect(after.inv).toEqual({ x: null, hash: null, status: "not_generated" });
    expect(after.doc).toEqual({ xml_hash: null, validation: null });

    await generate(tenant, id);
    const again = await tenant.as.put(`${url}/transaction`, {
      freeTradeZone: true,
      beneficiaryId: "FTZ-9",
      disclosedAgent: false,
    });
    expect(again.status, again.text).toBe(200);
    expect((await stored()).inv.x).toBeTruthy();
  });

  it.each([
    ["queued invoice status", "UPDATE invoices SET einvoice_status = 'queued' WHERE id = $1"],
    ["submitted invoice status", "UPDATE invoices SET einvoice_status = 'submitted' WHERE id = $1"],
    ["accepted invoice status", "UPDATE invoices SET einvoice_status = 'accepted' WHERE id = $1"],
    [
      "submitted document",
      "UPDATE einvoice_documents SET status = 'submitted', provider = 'acube', submitted_at = now() WHERE invoice_id = $1",
    ],
    [
      "document with a provider message id",
      "UPDATE einvoice_documents SET provider_message_id = 'msg-1' WHERE invoice_id = $1",
    ],
    [
      "locally queued document (generated, retry scheduled)",
      "UPDATE einvoice_documents SET status = 'generated', next_retry_at = now() + interval '1 hour' WHERE invoice_id = $1",
    ],
    ["document with attempts", "UPDATE einvoice_documents SET attempts = 1 WHERE invoice_id = $1"],
    [
      "cleared document",
      "UPDATE einvoice_documents SET status = 'cleared', cleared_at = now() WHERE invoice_id = $1",
    ],
  ])("refuses a change once the e-invoice has a %s", async (_name, sql) => {
    const { tenant, id, url } = await setup();
    await generate(tenant, id);
    await h.sql(sql, [id]);
    const refused = await tenant.as.put(`${url}/transaction`, { freeTradeZone: true });
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.code).toBe("EINVOICE_TRANSACTION_CHANGE_UNAVAILABLE");
    const [row] = await h.sql("SELECT einvoice_transaction FROM invoices WHERE id = $1", [id]);
    expect(row.einvoice_transaction).toBeNull();
  });

  it("duplicate and recurring copies of an invoice do not carry the transaction details", async () => {
    const { tenant, base, draft, id, url } = await setup();
    const set = await tenant.as.put(`${url}/transaction`, {
      freeTradeZone: true,
      beneficiaryId: "FTZ-COPY",
    });
    expect(set.status, set.text).toBe(200);

    // A duplicate is a new document built from the same fields; the column is not an input.
    const smuggled = await tenant.as.post(`${base}/invoices`, {
      ...draft,
      einvoiceTransaction: { freeTradeZone: true },
    });
    expect(smuggled.status, smuggled.text).toBe(400);
    const copy = await tenant.as.post(`${base}/invoices`, draft);
    expect(copy.status, copy.text).toBe(200);
    expect(copy.body.id).not.toBe(id);

    const template = await tenant.as.post(`${base}/recurring-invoices`, {
      customerName: "Acme Gulf FZ-LLC",
      contactId: draft.contactId,
      frequency: "monthly",
      startDate: dubaiToday(),
      lines: draft.lines.map((l) => ({ ...l, vatRate: 0.05 })),
    });
    expect(template.status, template.text).toBe(200);
    await h.sql("UPDATE recurring_invoices SET next_run_date = $2 WHERE id = $1", [
      template.body.id,
      dubaiToday(),
    ]);
    const { generateDueRecurringInvoices } =
      await import("../../server/services/scheduler.service");
    await generateDueRecurringInvoices();
    const recurring = await h.sql<{ id: string }>(
      "SELECT id FROM invoices WHERE company_id = $1 AND source = 'recurring'",
      [tenant.company.id]
    );
    expect(recurring.length).toBeGreaterThan(0);

    const rows = await h.sql<{ id: string; einvoice_transaction: unknown }>(
      "SELECT id, einvoice_transaction FROM invoices WHERE company_id = $1 AND id <> $2",
      [tenant.company.id, id]
    );
    expect(rows.length).toBeGreaterThanOrEqual(2);
    for (const row of rows) expect(row.einvoice_transaction).toBeNull();
  });

  it("an invoice with a null column generates the same XML as before, also after the details are cleared", async () => {
    const { tenant, id, url } = await setup();
    const baseline = await generate(tenant, id);
    const set = await tenant.as.put(`${url}/transaction`, {
      freeTradeZone: true,
      beneficiaryId: "FTZ-1",
    });
    expect(set.status, set.text).toBe(200);
    expect(await generate(tenant, id)).not.toBe(baseline);
    const cleared = await tenant.as.put(`${url}/transaction`, {});
    expect(cleared.status, cleared.text).toBe(200);
    expect(cleared.body.transaction).toBeNull();
    const [row] = await h.sql("SELECT einvoice_transaction FROM invoices WHERE id = $1", [id]);
    expect(row.einvoice_transaction).toBeNull();
    expect(await generate(tenant, id)).toBe(baseline);
  });
});
