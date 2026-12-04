// T-331 - once the ASP has taken an e-invoice (submitted / accepted / cleared) the seller cannot
// void the invoice or credit note: the correction is a credit note. A rejected, failed or
// never-submitted document still voids.
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-01-20";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

const newTenant = () =>
  h.createTenant({
    companyColumns: {
      emirate: "dubai",
      trn_vat_number: "100000000000013",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });

async function issueInvoice(t: Tenant): Promise<string> {
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Guard LLC",
    date,
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Services", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  return draft.body.id as string;
}

async function issueCreditNote(t: Tenant, invoiceId: string): Promise<string> {
  const cn = await t.as.post(`${base(t)}/invoices/${invoiceId}/credit-note`, {
    date,
    lines: [{ description: "Services", quantity: 1, unitPrice: 100, vatRate: 5 }],
  });
  expect(cn.status, cn.text).toBe(201);
  return cn.body.id as string;
}

/** Seed the ASP state the way the submission service leaves it (invoice row + document row). */
async function seedEInvoice(t: Tenant, id: string, status: string) {
  await h.sql(`UPDATE invoices SET einvoice_status = $2 WHERE id = $1::uuid`, [id, status]);
  await h.sql(
    `INSERT INTO einvoice_documents (company_id, invoice_id, status)
     VALUES ($1::uuid, $2::uuid, $3)
     ON CONFLICT (invoice_id) DO UPDATE SET status = EXCLUDED.status`,
    [t.company.id, id, status]
  );
}

const journalCount = async (t: Tenant) =>
  (
    await h.sql<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM journal_entries WHERE company_id = $1::uuid`,
      [t.company.id]
    )
  )[0].n;

const statusOf = async (id: string) =>
  (await h.sql<{ status: string }>(`SELECT status FROM invoices WHERE id = $1::uuid`, [id]))[0]
    .status;

const voidInvoiceReq = (t: Tenant, id: string) =>
  t.as.patch(`/api/invoices/${id}/status`, { status: "void" });
const voidCreditNoteReq = (t: Tenant, id: string) => t.as.post(`/api/credit-notes/${id}/void`, {});

for (const asp of ["accepted", "submitted", "cleared"]) {
  it(`T-331: an invoice the ASP holds (${asp}) cannot be voided`, async () => {
    const t = await newTenant();
    const id = await issueInvoice(t);
    await seedEInvoice(t, id, asp);
    const before = await journalCount(t);
    const res = await voidInvoiceReq(t, id);
    expect(res.status, res.text).toBe(409);
    expect(res.body.code).toBe("EINVOICE_VOID_REQUIRES_CREDIT_NOTE");
    expect(await statusOf(id)).not.toBe("void");
    expect(await journalCount(t)).toBe(before);
  });
}

it("T-331: a rejected invoice still voids", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await seedEInvoice(t, id, "rejected");
  const res = await voidInvoiceReq(t, id);
  expect(res.status, res.text).toBe(200);
  expect(await statusOf(id)).toBe("void");
});

const MSG = "acube-doc-1";

for (const status of ["failed", "rejected"]) {
  it(`T-331: ${status} with a provider message id cannot be voided (ASP holds it)`, async () => {
    const t = await newTenant();
    const id = await issueInvoice(t);
    await seedEInvoice(t, id, status);
    await h.sql(
      `UPDATE einvoice_documents SET provider_message_id = $2 WHERE invoice_id = $1::uuid`,
      [id, MSG]
    );
    const res = await voidInvoiceReq(t, id);
    expect(res.status, res.text).toBe(409);
    expect(res.body.code).toBe("EINVOICE_VOID_REQUIRES_CREDIT_NOTE");
    expect(await statusOf(id)).not.toBe("void");
  });
}

it("T-331: the invoice row's provider message id alone also blocks the void", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await seedEInvoice(t, id, "failed");
  await h.sql(`UPDATE invoices SET einvoice_provider_message_id = $2 WHERE id = $1::uuid`, [
    id,
    MSG,
  ]);
  const res = await voidInvoiceReq(t, id);
  expect(res.status, res.text).toBe(409);
});

it("T-331: failed without a provider message id still voids", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await seedEInvoice(t, id, "failed");
  const res = await voidInvoiceReq(t, id);
  expect(res.status, res.text).toBe(200);
  expect(await statusOf(id)).toBe("void");
});

it("T-331: a locally queued invoice still voids", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await seedEInvoice(t, id, "generated");
  await h.sql(
    `UPDATE einvoice_documents SET delivery_status = 'queued' WHERE invoice_id = $1::uuid`,
    [id]
  );
  const res = await voidInvoiceReq(t, id);
  expect(res.status, res.text).toBe(200);
  expect(await statusOf(id)).toBe("void");
});

it("T-331: deliveryStatus=delivered alone blocks the void", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await seedEInvoice(t, id, "generated");
  await h.sql(
    `UPDATE einvoice_documents SET delivery_status = 'delivered' WHERE invoice_id = $1::uuid`,
    [id]
  );
  const res = await voidInvoiceReq(t, id);
  expect(res.status, res.text).toBe(409);
  expect(await statusOf(id)).not.toBe("void");
});

it("T-331: reportingStatus=reported alone blocks the void", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await seedEInvoice(t, id, "generated");
  await h.sql(
    `UPDATE einvoice_documents SET reporting_status = 'reported' WHERE invoice_id = $1::uuid`,
    [id]
  );
  const res = await voidInvoiceReq(t, id);
  expect(res.status, res.text).toBe(409);
  expect(await statusOf(id)).not.toBe("void");
});

it("T-331: only the invoice row status (no document row) blocks the void", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await h.sql(`UPDATE invoices SET einvoice_status = 'accepted' WHERE id = $1::uuid`, [id]);
  const res = await voidInvoiceReq(t, id);
  expect(res.status, res.text).toBe(409);
  expect(await statusOf(id)).not.toBe("void");
});

it("T-331: a never-submitted invoice still voids", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  const res = await voidInvoiceReq(t, id);
  expect(res.status, res.text).toBe(200);
  expect(await statusOf(id)).toBe("void");
});

it("T-331: a credit note the ASP accepted cannot be voided", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  const cnId = await issueCreditNote(t, id);
  await seedEInvoice(t, cnId, "accepted");
  const before = await journalCount(t);
  const res = await voidCreditNoteReq(t, cnId);
  expect(res.status, res.text).toBe(409);
  expect(res.body.code).toBe("EINVOICE_VOID_REQUIRES_CREDIT_NOTE");
  expect(await statusOf(cnId)).not.toBe("void");
  expect(await journalCount(t)).toBe(before);
});

it("T-331: a rejected or never-submitted credit note still voids", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  const rejected = await issueCreditNote(t, id);
  await seedEInvoice(t, rejected, "rejected");
  const r1 = await voidCreditNoteReq(t, rejected);
  expect(r1.status, r1.text).toBe(200);
  expect(await statusOf(rejected)).toBe("void");

  const fresh = await issueCreditNote(t, id);
  const r2 = await voidCreditNoteReq(t, fresh);
  expect(r2.status, r2.text).toBe(200);
  expect(await statusOf(fresh)).toBe("void");
});
