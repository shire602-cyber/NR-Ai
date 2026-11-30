/**
 * T-111: two tax-affecting write paths fell through to the default documents.write rule, so an
 * employee or bookkeeper (both hold documents.write, neither holds tax.submit) could cancel an
 * e-invoice at the ASP and add or delete VAT return adjustments. Both now demand tax.submit
 * (owner, admin, accountant). Roles here deliberately pass the default rule on the base so the
 * 403s prove the new rule, not documents.write.
 */
import { describe, expect, it, vi } from "vitest";
import type { EInvoiceProvider } from "../../server/services/einvoice-provider";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const providerCancel = vi.fn<EInvoiceProvider["cancel"]>(async (id) => ({
  providerMessageId: id,
  status: "cancelled",
}));
const spyProvider: EInvoiceProvider = {
  name: "acube",
  environment: "sandbox",
  capabilities: { submit: false, getStatus: false, receive: false, cancel: true },
  submit: async () => {
    throw new Error("Unexpected submit");
  },
  getStatus: async () => {
    throw new Error("Unexpected getStatus");
  },
  receive: async () => [],
  cancel: providerCancel,
  parseWebhook: () => null,
};
vi.mock("../../server/services/einvoice/providers/company-provider", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../server/services/einvoice/providers/company-provider")
  >()),
  getCompanyEInvoiceProvider: async () => spyProvider,
}));

const h = useHarness();

async function addMember(t: Tenant, role: string, name: string): Promise<Tenant> {
  const m = await h.createSecondTenant({ name });
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
    t.company.id,
    m.user.id,
    role,
  ]);
  return m;
}

function expectDenied(r: { status: number; body: any; text: string }) {
  expect(r.status, r.text).toBe(403);
  expect(r.body.code).toBe("PERMISSION_DENIED");
}

async function submittedInvoice(t: Tenant): Promise<string> {
  const created = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Example buyer",
    date: dubaiToday(),
    lines: [{ description: "Service", quantity: 1, unitPrice: 100, vatRate: 5 }],
  });
  expect(created.status, created.text).toBe(200);
  const id = created.body.id as string;
  const msg = "01a0ab23-24d8-7787-bd01-883b1b089b00";
  await h.sql(
    `UPDATE invoices SET einvoice_status = 'submitted', einvoice_provider = 'acube',
       einvoice_provider_message_id = $2 WHERE id = $1`,
    [id, msg]
  );
  await h.sql(
    `INSERT INTO einvoice_documents
       (company_id, invoice_id, status, provider, provider_message_id, delivery_status, validation)
     VALUES ($1, $2, 'submitted', 'acube', $3, 'sending', $4::jsonb)`,
    [t.company.id, id, msg, JSON.stringify({ valid: true, submission: { environment: "sandbox" } })]
  );
  return id;
}

const adjustment = {
  periodStart: "2026-01-01",
  periodEnd: "2026-03-31",
  kind: "tourist_refund",
  amount: 200,
  vatAmount: 10,
  reason: "Tourist refunds for Q1",
};

async function adjustmentCount(t: Tenant): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT count(*)::text AS n FROM vat_return_adjustments WHERE company_id = $1`,
    [t.company.id]
  );
  return Number(rows[0].n);
}

describe("T-111(a) e-invoice cancel requires tax.submit", () => {
  it("[T-111a] employee and bookkeeper get 403 and the ASP is never called", async () => {
    const t = await h.createTenant({ name: "CancelRbac" });
    const id = await submittedInvoice(t);
    providerCancel.mockClear();
    for (const role of ["employee", "bookkeeper"]) {
      const m = await addMember(t, role, `Cancel${role}`);
      expectDenied(await m.as.post(`/api/invoices/${id}/einvoice/cancel`, { reason: "nope" }));
    }
    expect(providerCancel).not.toHaveBeenCalled();
    const [inv] = await h.sql<{ einvoice_status: string }>(
      `SELECT einvoice_status FROM invoices WHERE id = $1`,
      [id]
    );
    expect(inv.einvoice_status).toBe("submitted");
  });

  it("[T-111a] accountant cancels through the provider", async () => {
    const t = await h.createTenant({ name: "CancelOk" });
    const id = await submittedInvoice(t);
    const accountant = await addMember(t, "accountant", "CancelAcct");
    providerCancel.mockClear();
    const r = await accountant.as.post(`/api/invoices/${id}/einvoice/cancel`, {
      reason: "issued in error",
    });
    expect(r.status, r.text).toBe(200);
    expect(r.body.status).toBe("cancelled");
    expect(providerCancel).toHaveBeenCalledTimes(1);
  });

  it("[T-111a] a foreign and a missing invoice give the same 404", async () => {
    const t = await h.createTenant({ name: "CancelOwnerB" });
    const id = await submittedInvoice(t);
    const outsider = await h.createSecondTenant({ name: "CancelOutsider" });
    providerCancel.mockClear();
    const foreign = await outsider.as.post(`/api/invoices/${id}/einvoice/cancel`, { reason: "x" });
    const missing = await outsider.as.post(
      `/api/invoices/00000000-0000-4000-8000-000000000000/einvoice/cancel`,
      { reason: "x" }
    );
    expect(foreign.status).toBe(404);
    expect(missing.status).toBe(404);
    expect({ ...foreign.body, requestId: null }).toEqual({ ...missing.body, requestId: null });
    expect(providerCancel).not.toHaveBeenCalled();
  });
});

describe("T-111(b) VAT adjustments require tax.submit", () => {
  it("[T-111b] employee and bookkeeper cannot add or delete adjustments", async () => {
    const t = await h.createTenant({ name: "AdjRbac" });
    const created = await t.as.post(`/api/companies/${t.company.id}/vat/adjustments`, adjustment);
    expect(created.status, created.text).toBe(201);
    expect(await adjustmentCount(t)).toBe(1);
    for (const role of ["employee", "bookkeeper"]) {
      const m = await addMember(t, role, `Adj${role}`);
      expectDenied(await m.as.post(`/api/companies/${t.company.id}/vat/adjustments`, adjustment));
      expectDenied(
        await m.as.delete(`/api/companies/${t.company.id}/vat/adjustments/${created.body.id}`)
      );
    }
    expect(await adjustmentCount(t)).toBe(1);
  });

  it("[T-111b] accountant adds and deletes an adjustment", async () => {
    const t = await h.createTenant({ name: "AdjOk" });
    const accountant = await addMember(t, "accountant", "AdjAcct");
    const created = await accountant.as.post(
      `/api/companies/${t.company.id}/vat/adjustments`,
      adjustment
    );
    expect(created.status, created.text).toBe(201);
    expect(await adjustmentCount(t)).toBe(1);
    const del = await accountant.as.delete(
      `/api/companies/${t.company.id}/vat/adjustments/${created.body.id}`
    );
    expect(del.status, del.text).toBe(200);
    expect(await adjustmentCount(t)).toBe(0);
  });

  it("[T-111b] a non-member gets the same refusal for a foreign and a missing adjustment", async () => {
    const t = await h.createTenant({ name: "AdjOwnerB" });
    const created = await t.as.post(`/api/companies/${t.company.id}/vat/adjustments`, adjustment);
    const outsider = await h.createSecondTenant({ name: "AdjOutsider" });
    const foreign = await outsider.as.delete(
      `/api/companies/${t.company.id}/vat/adjustments/${created.body.id}`
    );
    const missing = await outsider.as.delete(
      `/api/companies/${t.company.id}/vat/adjustments/00000000-0000-4000-8000-000000000000`
    );
    expect(foreign.status, foreign.text).toBe(404);
    expect(missing.status, missing.text).toBe(404);
    expect({ ...foreign.body, requestId: null }).toEqual({ ...missing.body, requestId: null });
    expect(await adjustmentCount(t)).toBe(1);
  });
});
