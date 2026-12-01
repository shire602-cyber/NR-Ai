import { randomUUID } from "node:crypto";
import { expect, it } from "vitest";
import { useHarness } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

// A removed provider can still be named by rows written before it was retired.
// The status view, provider health and settings must read them as "not connected".
it("treats a company and document left on a removed provider as not connected", async () => {
  const tenant = await h.createTenant({
    companyColumns: {
      einvoice_partner: "complyance",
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
  const invoiceId = created.body.id;
  const docId = randomUUID();
  await h.sql(
    `UPDATE invoices SET status = 'sent', einvoice_status = 'accepted', einvoice_provider = 'complyance',
       einvoice_provider_message_id = $2 WHERE id = $1`,
    [invoiceId, docId]
  );
  await h.sql(
    `INSERT INTO einvoice_documents
       (company_id, invoice_id, status, provider, provider_message_id, delivery_status,
        provider_status, validation)
     VALUES ($1, $2, 'accepted', 'complyance', $3, 'delivered', 'final_valid', $4::jsonb)`,
    [companyId, invoiceId, docId, { submission: { environment: "sandbox" } }]
  );
  await h.sql(
    `INSERT INTO einvoice_legal_entities (company_id, provider, environment, tin, status)
     VALUES ($1, 'complyance', 'sandbox', '1001234567', 'active')`,
    [companyId]
  );

  const prefix = `/api/companies/${companyId}/einvoicing`;
  const health = await tenant.as.get(`${prefix}/provider`);
  expect(health.status, health.text).toBe(200);
  expect(health.body.status).not.toBe("configured");
  expect(health.body.provider ?? null).toBeNull();

  const settings = await tenant.as.get(`${prefix}/settings`);
  expect(settings.status, settings.text).toBe(200);

  const partner = await tenant.as.get(`/api/companies/${companyId}/einvoice/partner`);
  expect(partner.status, partner.text).toBe(200);

  const status = await tenant.as.get(`/api/invoices/${invoiceId}/einvoice/status`);
  expect(status.status, status.text).toBe(200);
  expect(status.body.transmission).toMatchObject({
    connected: false,
    canSubmit: false,
    canRefresh: false,
  });

  const batch = await tenant.as.get(`${prefix}/compliance?invoiceIds=${invoiceId}`);
  expect(batch.status, batch.text).toBe(200);
  expect(batch.body.documents).toHaveLength(1);
});

// The provider's own words ("delivery_success") and an unproven "reported" must never read as final
// for a provider that is no longer in the build.
it("shows a removed provider's receipt as sent and does not trust reporting without evidence", async () => {
  const tenant = await h.createTenant({
    companyColumns: {
      einvoice_partner: "complyance",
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
  const invoiceId = created.body.id;
  const docId = randomUUID();
  await h.sql(
    `UPDATE invoices SET status = 'sent', einvoice_status = 'cleared', einvoice_provider = 'complyance',
       einvoice_provider_message_id = $2 WHERE id = $1`,
    [invoiceId, docId]
  );
  await h.sql(
    `INSERT INTO einvoice_documents
       (company_id, invoice_id, status, provider, provider_message_id, delivery_status,
        provider_status, reporting_status, validation)
     VALUES ($1, $2, 'cleared', 'complyance', $3, 'delivered', 'delivery_success', 'reported', $4::jsonb)`,
    [companyId, invoiceId, docId, { submission: { environment: "sandbox" } }]
  );

  const status = await tenant.as.get(`/api/invoices/${invoiceId}/einvoice/status`);
  expect(status.status, status.text).toBe(200);
  expect(status.body.status).not.toBe("cleared");
  expect(status.body.status).not.toBe("accepted");
  expect(status.body.submissionState).toBe("sent");
  expect(status.body.tracks.reporting.status).not.toBe("reported");

  const { customerEInvoiceOutcome } =
    await import("../../server/services/einvoice/customer-outcome");
  const { storage } = await import("../../server/storage");
  const { getEInvoiceDocument } = await import("../../server/services/einvoice/store");
  const invoice = (await storage.getInvoice(invoiceId, companyId))!;
  const doc = await getEInvoiceDocument(companyId, invoiceId);
  expect(customerEInvoiceOutcome(invoice, doc)?.status).toBe("submitted");
});
