// T-358 - a local e-invoice cancel and a migration unwind must not touch an invoice the ASP may
// still hold (a provider message id), whatever status we mapped since.
import { expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const mig = (t: Tenant) => `${base(t)}/migrations`;
const addDays = (iso: string, days: number) => {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
};
const CUT_OVER = addDays(dubaiToday(), -120);
const INVOICE_DATE = addDays(CUT_OVER, -60);

async function postedBatch(t: Tenant) {
  const b = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "ENBD",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(b.status, b.text).toBeLessThan(300);
  const [acct] = await h.sql<{ code: string }>(`SELECT code FROM accounts WHERE id = $1`, [
    b.body.glAccountId,
  ]);
  const tb = [
    "account_code,account_name,debit,credit",
    `${acct.code},Bank,"20,000.00",`,
    "1040,Accounts Receivable,1500.00,",
    "3010,Capital,,21500.00",
  ].join("\n");
  const invoices = [
    "invoice_number,customer_name,invoice_date,due_date,total,amount_outstanding",
    `INV-1001,Gulf Retail LLC,${INVOICE_DATE},${addDays(INVOICE_DATE, 30)},1000.00,1000.00`,
    `INV-1002,New Customer FZE,${INVOICE_DATE},${addDays(INVOICE_DATE, 30)},700.00,500.00`,
  ].join("\n");
  await t.as.post(`${base(t)}/customer-contacts`, { name: "Gulf Retail LLC" });
  const created = await t.as.post(mig(t), {
    scope: "balances_ar_ap",
    sourceName: "generic",
    cutOverDate: CUT_OVER,
    estimatedHours: 4,
    implementationOwnerUserId: t.user.id,
  });
  expect(created.status, created.text).toBe(201);
  const id = created.body.id as string;
  for (const [type, csv] of [
    ["trial_balance", tb],
    ["open_invoices", invoices],
  ] as const) {
    const r = await t.as.put(`${mig(t)}/${id}/files/${type}`, { csv });
    expect(r.status, r.text).toBe(200);
  }
  const rows = await t.as.get(`${mig(t)}/${id}/rows?status=unresolved`);
  for (const row of rows.body as Array<{ id: string; allowedResolutions: string[] }>) {
    if (!row.allowedResolutions.includes("create_party")) continue;
    const r = await t.as.post(`${mig(t)}/${id}/rows/${row.id}/resolve`, { action: "create_party" });
    expect(r.status, r.text).toBe(200);
  }
  const controls = {
    tbDebit: "21500.00",
    tbCredit: "21500.00",
    ar: "1500.00",
    signedBy: "Sara Ali, owner",
    signedOn: CUT_OVER,
    evidenceRef: "Signed trial balance, 2 pages",
  };
  expect((await t.as.put(`${mig(t)}/${id}/controls`, controls)).status).toBe(200);
  for (const step of ["validate", "draft", "approve", "post"]) {
    const r = await t.as.post(`${mig(t)}/${id}/${step}`);
    expect(r.status, `${step}: ${r.text}`).toBe(200);
  }
  return id;
}

const date = "2026-01-20";
const MSG = "acube-doc-358";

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

const cancelReq = (t: Tenant, id: string) =>
  t.as.post(`/api/invoices/${id}/einvoice/cancel`, { reason: "Customer withdrew the order" });
const einvStatus = async (id: string) =>
  (
    await h.sql<{ s: string }>(`SELECT einvoice_status AS s FROM invoices WHERE id = $1::uuid`, [
      id,
    ])
  )[0].s;

const EXPECTED_CODE: Record<string, string> = {
  cancelled: "EINVOICE_INVALID_TRANSITION",
  failed: "EINVOICE_RESUBMIT_REQUIRED",
  rejected: "EINVOICE_RESUBMIT_REQUIRED",
};

for (const status of ["cancelled", "failed", "rejected"]) {
  it(`T-358: ${status} with a provider message id on the invoice cannot be cancelled locally`, async () => {
    const t = await newTenant();
    const id = await issueInvoice(t);
    await h.sql(
      `UPDATE invoices SET einvoice_status = $2, einvoice_provider_message_id = $3 WHERE id = $1::uuid`,
      [id, status, MSG]
    );
    const res = await cancelReq(t, id);
    expect(res.status, res.text).toBe(409);
    expect(res.body.code).toBe(EXPECTED_CODE[status]);
    expect(await einvStatus(id)).toBe(status);
  });
}

it("T-358: a document-row message id also blocks the cancel", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await h.sql(`UPDATE invoices SET einvoice_status = 'generated' WHERE id = $1::uuid`, [id]);
  await h.sql(
    `INSERT INTO einvoice_documents (company_id, invoice_id, status, provider_message_id)
     VALUES ($1::uuid, $2::uuid, 'generated', $3)`,
    [t.company.id, id, MSG]
  );
  const res = await cancelReq(t, id);
  expect(res.status, res.text).toBe(409);
  expect(res.body.code).toBe("EINVOICE_CREDIT_NOTE_REQUIRED");
  expect(await einvStatus(id)).toBe("generated");
});

// The service seam, with a provider the test controls (the route needs a configured ASP).
async function cancelViaService(t: Tenant, id: string, withProvider?: (p: unknown) => void) {
  const { MockEInvoiceProvider } = await import("../../server/services/einvoice-provider");
  const provider = new MockEInvoiceProvider();
  withProvider?.(provider);
  const { storage } = await import("../../server/storage");
  const { cancelAndPersist } = await import("../../server/services/einvoice/workflow");
  const invoice = (await storage.getInvoice(id, t.company.id))!;
  const company = (await storage.getCompany(t.company.id))!;
  return cancelAndPersist({
    invoice,
    company,
    provider,
    reason: "Customer withdrew the order",
  });
}

it("T-358: cancelAndPersist refuses a queued e-invoice", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await h.sql(`UPDATE invoices SET einvoice_status = 'queued' WHERE id = $1::uuid`, [id]);
  const res = await cancelViaService(t, id);
  expect(res.ok).toBe(false);
  expect((res as { status: number }).status).toBe(409);
  expect(await einvStatus(id)).toBe("queued");
});

it("T-358: cancelAndPersist refuses cancelled and failed with a message id", async () => {
  for (const status of ["cancelled", "failed", "rejected"]) {
    const t = await newTenant();
    const id = await issueInvoice(t);
    await h.sql(
      `UPDATE invoices SET einvoice_status = $2, einvoice_provider_message_id = $3 WHERE id = $1::uuid`,
      [id, status, MSG]
    );
    const res = await cancelViaService(t, id);
    expect(res.ok, status).toBe(false);
    expect((res as { code: string }).code, status).toBe(EXPECTED_CODE[status]);
    expect(await einvStatus(id)).toBe(status);
  }
});

it("T-358: a generated e-invoice with no message id still cancels", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await h.sql(`UPDATE invoices SET einvoice_status = 'generated' WHERE id = $1::uuid`, [id]);
  const res = await cancelViaService(t, id);
  expect(res.ok).toBe(true);
  expect(await einvStatus(id)).toBe("cancelled");
});

it("T-358: failed with an id and a retry scheduled is still in progress", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await h.sql(
    `UPDATE invoices SET einvoice_status = 'failed', einvoice_provider_message_id = $2 WHERE id = $1::uuid`,
    [id, MSG]
  );
  await h.sql(
    `INSERT INTO einvoice_documents (company_id, invoice_id, status, provider_message_id, attempts, next_retry_at)
     VALUES ($1::uuid, $2::uuid, 'failed', $3, 1, now() + interval '1 hour')`,
    [t.company.id, id, MSG]
  );
  const res = await cancelViaService(t, id);
  expect(res.ok).toBe(false);
  expect((res as { code: string }).code).toBe("EINVOICE_SUBMISSION_IN_PROGRESS");
  const routed = await cancelReq(t, id);
  expect(routed.status, routed.text).toBe(409);
  expect(routed.body.code).toBe("EINVOICE_SUBMISSION_IN_PROGRESS");
});

it("T-358: a submitted e-invoice with an id cancels through the provider", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await h.sql(
    `UPDATE invoices SET einvoice_status = 'submitted', einvoice_provider_message_id = $2 WHERE id = $1::uuid`,
    [id, MSG]
  );
  let spy: ReturnType<typeof vi.spyOn> | undefined;
  const res = await cancelViaService(t, id, (p) => {
    const provider = p as { cancel: (...a: unknown[]) => unknown };
    spy = vi.spyOn(provider, "cancel");
  });
  expect(res.ok).toBe(true);
  expect(spy).toHaveBeenCalledWith(MSG, "Customer withdrew the order");
  expect(await einvStatus(id)).toBe("cancelled");
});

it("T-358: a submitted e-invoice whose id is only on the document row cancels at the provider", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await h.sql(`UPDATE invoices SET einvoice_status = 'submitted' WHERE id = $1::uuid`, [id]);
  await h.sql(
    `INSERT INTO einvoice_documents (company_id, invoice_id, status, provider_message_id)
     VALUES ($1::uuid, $2::uuid, 'submitted', $3)`,
    [t.company.id, id, MSG]
  );
  let spy: ReturnType<typeof vi.spyOn> | undefined;
  const res = await cancelViaService(t, id, (p) => {
    const provider = p as { cancel: (...a: unknown[]) => unknown };
    spy = vi.spyOn(provider, "cancel");
  });
  expect(res.ok).toBe(true);
  expect(spy).toHaveBeenCalledWith(MSG, "Customer withdrew the order");
});

it("T-358: provider ids that disagree on a submitted e-invoice are a reference conflict", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await h.sql(
    `UPDATE invoices SET einvoice_status = 'submitted', einvoice_provider_message_id = $2 WHERE id = $1::uuid`,
    [id, MSG]
  );
  await h.sql(
    `INSERT INTO einvoice_documents (company_id, invoice_id, status, provider_message_id)
     VALUES ($1::uuid, $2::uuid, 'submitted', $3)`,
    [t.company.id, id, `${MSG}-other`]
  );
  const res = await cancelViaService(t, id);
  expect(res.ok).toBe(false);
  expect((res as { code: string }).code).toBe("EINVOICE_PROVIDER_REFERENCE_CONFLICT");
  expect(await einvStatus(id)).toBe("submitted");
});

it("T-358: failed with a document-row-only id and no retry needs a re-submit", async () => {
  const t = await newTenant();
  const id = await issueInvoice(t);
  await h.sql(`UPDATE invoices SET einvoice_status = 'failed' WHERE id = $1::uuid`, [id]);
  await h.sql(
    `INSERT INTO einvoice_documents (company_id, invoice_id, status, provider_message_id)
     VALUES ($1::uuid, $2::uuid, 'failed', $3)`,
    [t.company.id, id, MSG]
  );
  const res = await cancelViaService(t, id);
  expect(res.ok).toBe(false);
  expect((res as { code: string }).code).toBe("EINVOICE_RESUBMIT_REQUIRED");
  expect(await einvStatus(id)).toBe("failed");
});

for (const status of ["accepted", "cleared"]) {
  it(`T-358: legacy ${status} with no provider id needs a credit note`, async () => {
    const t = await newTenant();
    const id = await issueInvoice(t);
    await h.sql(`UPDATE invoices SET einvoice_status = $2 WHERE id = $1::uuid`, [id, status]);
    const res = await cancelViaService(t, id);
    expect(res.ok, status).toBe(false);
    expect((res as { code: string }).code, status).toBe("EINVOICE_CREDIT_NOTE_REQUIRED");
    expect(await einvStatus(id)).toBe(status);
  });
}

async function batchInvoice(t: Tenant, number: string) {
  const [inv] = await h.sql<{ id: string }>(
    `SELECT id FROM invoices WHERE company_id = $1 AND number = $2`,
    [t.company.id, number]
  );
  return inv.id;
}

it("T-358: unwind is blocked when a batch invoice is failed with a provider message id", async () => {
  const t = await h.createTenant({ name: "T358Failed" });
  const id = await postedBatch(t);
  const inv = await batchInvoice(t, "INV-1001");
  await h.sql(
    `UPDATE invoices SET einvoice_status = 'failed', einvoice_provider_message_id = $2 WHERE id = $1::uuid`,
    [inv, MSG]
  );
  const refused = await t.as.post(`${mig(t)}/${id}/reverse`, { reason: "Wrong cut-over" });
  expect(refused.status, refused.text).toBe(409);
  expect(refused.body.code).toBe("MIGRATION_UNWIND_BLOCKED");
  expect(JSON.stringify(refused.body)).toContain("einvoice_handoff");
}, 600_000);

it("T-358: an already-void batch invoice is not an unwind blocker, and each blocker counts once", async () => {
  const t = await h.createTenant({ name: "T358Once" });
  const id = await postedBatch(t);
  const voided = await batchInvoice(t, "INV-1001");
  const live = await batchInvoice(t, "INV-1002");
  await h.sql(
    `UPDATE invoices SET status = 'void', einvoice_status = 'accepted' WHERE id = $1::uuid`,
    [voided]
  );
  // The live invoice meets both conditions: delivered to the ASP and a submission claim in flight.
  await h.sql(`UPDATE invoices SET einvoice_status = 'accepted' WHERE id = $1::uuid`, [live]);
  await h.sql(
    `INSERT INTO einvoice_documents (company_id, invoice_id, status, submit_claimed_at)
     VALUES ($1::uuid, $2::uuid, 'accepted', now())`,
    [t.company.id, live]
  );
  const refused = await t.as.post(`${mig(t)}/${id}/reverse`, { reason: "Wrong cut-over" });
  expect(refused.status, refused.text).toBe(409);
  expect(refused.body.code).toBe("MIGRATION_UNWIND_BLOCKED");
  expect(JSON.stringify(refused.body)).toContain(`"reason":"einvoice_handoff","count":1`);
}, 600_000);

it("T-358: a void batch invoice's payment is not an unwind blocker", async () => {
  const t = await h.createTenant({ name: "T358VoidPay" });
  const id = await postedBatch(t);
  const voided = await batchInvoice(t, "INV-1001");
  const live = await batchInvoice(t, "INV-1002");
  await h.sql(
    `INSERT INTO invoice_payments (invoice_id, company_id, amount, date, method, created_by)
     VALUES ($1::uuid, $2::uuid, 100, now(), 'bank', $3::uuid)`,
    [voided, t.company.id, t.user.id]
  );
  await h.sql(`UPDATE invoices SET status = 'void' WHERE id = $1::uuid`, [voided]);
  // Keep the unwind refused (live invoice held by the ASP) so the blocker list can be read.
  await h.sql(`UPDATE invoices SET einvoice_status = 'accepted' WHERE id = $1::uuid`, [live]);
  const refused = await t.as.post(`${mig(t)}/${id}/reverse`, { reason: "Wrong cut-over" });
  expect(refused.status, refused.text).toBe(409);
  expect(refused.body.code).toBe("MIGRATION_UNWIND_BLOCKED");
  expect(JSON.stringify(refused.body)).toContain("einvoice_handoff");
  expect(JSON.stringify(refused.body)).not.toContain("invoice_payments");
}, 600_000);
