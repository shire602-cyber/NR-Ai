import { expect, it } from "vitest";
import { useHarness } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

// T-190: a document left on a provider that was removed from the build cannot be "restored".
// A retry answers EINVOICE_PROVIDER_REMOVED (a 409), and a legacy final-invalid row keeps the
// "credit note and new invoice" guidance.
async function seed(partner: string | null, errorCode: string | null) {
  const tenant = await h.createTenant({
    companyColumns: {
      ...(partner ? { einvoice_partner: partner } : {}),
      einvoice_scope: "b2b",
      einvoice_go_live_date: "2025-01-01",
      trn_vat_number: "100123456700003",
    },
  });
  const companyId = tenant.company.id;
  const created = await tenant.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "Example buyer",
    customerTrn: "100200300400003",
    date: dubaiToday(),
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Service", quantity: 1, unitPrice: 100, vatRate: 5 }],
  });
  expect(created.status, created.text).toBe(200);
  const invoiceId = created.body.id as string;
  await h.sql(
    `UPDATE invoices SET status = 'sent', einvoice_status = 'failed', einvoice_provider = 'complyance'
     WHERE id = $1`,
    [invoiceId]
  );
  await h.sql(
    `INSERT INTO einvoice_documents
       (company_id, invoice_id, status, provider, delivery_status, attempts, last_error_code,
        validation)
     VALUES ($1, $2, 'failed', 'complyance', 'delivery_failed', 1, $3, $4::jsonb)`,
    [
      companyId,
      invoiceId,
      errorCode,
      {
        submission: { environment: "production", providerAttempted: true, operationId: "op-1" },
      },
    ]
  );
  return { tenant, invoiceId };
}

for (const partner of [null, "complyance"]) {
  it(`answers 409 EINVOICE_PROVIDER_REMOVED when retrying a removed provider's document (partner ${partner})`, async () => {
    const { tenant, invoiceId } = await seed(partner, null);
    const res = await tenant.as.post(`/api/invoices/${invoiceId}/einvoice/resubmit`, {});
    expect(res.status, res.text).toBe(409);
    expect(res.body.code ?? res.body.error?.code).toBe("EINVOICE_PROVIDER_REMOVED");
  });
}

it("keeps the new-invoice guidance for a legacy final-invalid row of a removed provider", async () => {
  const { tenant, invoiceId } = await seed(null, "COMPLYANCE_FINAL_INVALID");
  const status = await tenant.as.get(`/api/invoices/${invoiceId}/einvoice/status`);
  expect(status.status, status.text).toBe(200);
  expect(status.body.rejection).toMatchObject({
    creditNoteRequired: true,
    newDocumentRequired: true,
    resubmittable: false,
  });
  const res = await tenant.as.post(`/api/invoices/${invoiceId}/einvoice/resubmit`, {});
  expect(res.status, res.text).toBe(409);
  expect(res.body.code ?? res.body.error?.code).toBe("EINVOICE_NEW_DOCUMENT_REQUIRED");
});

it("does not ask for a new document on an unrelated error code", async () => {
  const { tenant, invoiceId } = await seed(null, "EINVOICE_DELIVERY_FAILED");
  const status = await tenant.as.get(`/api/invoices/${invoiceId}/einvoice/status`);
  expect(status.body.rejection).toMatchObject({ creditNoteRequired: false });
});
