import { createHash } from "node:crypto";
import { expect, it } from "vitest";
import { useHarness } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

/** A realistic final-invalid rejection: the number is proven used at the provider. */
type FinalOpts = { messageId: boolean; creditNote?: boolean; correctionUncertain?: boolean };
const XML = "<Invoice>t190</Invoice>";
const XML_HASH = createHash("sha256").update(XML).digest("hex");

// T-190: a document left on a provider that was removed from the build cannot be "restored".
// A retry answers EINVOICE_PROVIDER_REMOVED (a 409), and a legacy final-invalid row keeps the
// "credit note and new invoice" guidance.
async function seed(partner: string | null, errorCode: string | null, final?: FinalOpts) {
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
  const msg = final?.messageId ? "msg-t190" : null;
  await h.sql(
    `UPDATE invoices SET status = 'sent', einvoice_status = $2, einvoice_provider = 'complyance',
       einvoice_provider_message_id = $3, einvoice_xml = $4, einvoice_hash = $5,
       invoice_type = $6
     WHERE id = $1`,
    [
      invoiceId,
      final ? "rejected" : "failed",
      msg,
      final ? XML : null,
      final ? XML_HASH : null,
      final?.creditNote ? "credit_note" : "invoice",
    ]
  );
  await h.sql(
    `INSERT INTO einvoice_documents
       (company_id, invoice_id, status, provider, provider_message_id, delivery_status, attempts,
        last_error_code, provider_status, xml_hash, validation)
     VALUES ($1, $2, $3, 'complyance', $4, $5, 1, $6, $7, $8, $9::jsonb)`,
    [
      companyId,
      invoiceId,
      final ? "rejected" : "failed",
      msg,
      final ? "rejected" : "delivery_failed",
      errorCode,
      final ? "final_invalid" : null,
      final ? XML_HASH : null,
      {
        submission: {
          environment: "production",
          providerAttempted: true,
          operationId: "op-1",
          ...(final?.correctionUncertain ? { correctionUncertain: true } : {}),
          environmentVerifiedAt: "2026-01-01T00:00:00.000Z",
        },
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

it("keeps the credit note guidance for a proven final-invalid row of a removed provider", async () => {
  const { tenant, invoiceId } = await seed(null, "COMPLYANCE_FINAL_INVALID", { messageId: true });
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

it("does not advise a credit note for a credit note document", async () => {
  const { tenant, invoiceId } = await seed(null, "COMPLYANCE_FINAL_INVALID", {
    messageId: true,
    creditNote: true,
  });
  const status = await tenant.as.get(`/api/invoices/${invoiceId}/einvoice/status`);
  expect(status.status, status.text).toBe(200);
  expect(status.body.rejection).toMatchObject({ creditNoteRequired: false });
});

it("does not advise a credit note while a correction of the document is unverified", async () => {
  const { tenant, invoiceId } = await seed(null, "COMPLYANCE_FINAL_INVALID", {
    messageId: true,
    correctionUncertain: true,
  });
  const status = await tenant.as.get(`/api/invoices/${invoiceId}/einvoice/status`);
  expect(status.status, status.text).toBe(200);
  expect(status.body.rejection).toMatchObject({ creditNoteRequired: false });
});

it("does not advise a credit note when no provider message id proves the number was used", async () => {
  const { tenant, invoiceId } = await seed(null, "COMPLYANCE_FINAL_INVALID", { messageId: false });
  const status = await tenant.as.get(`/api/invoices/${invoiceId}/einvoice/status`);
  expect(status.status, status.text).toBe(200);
  expect(status.body.rejection).toMatchObject({ creditNoteRequired: false });
});

it("does not ask for a new document on an unrelated error code", async () => {
  const { tenant, invoiceId } = await seed(null, "EINVOICE_DELIVERY_FAILED");
  const status = await tenant.as.get(`/api/invoices/${invoiceId}/einvoice/status`);
  expect(status.body.rejection).toMatchObject({ creditNoteRequired: false });
});
