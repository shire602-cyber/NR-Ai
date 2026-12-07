// T-645: a non-business HTTP refusal (401, 402) after the final attempt must leave the invoice
// resendable, not stuck behind EINVOICE_ALREADY_SUBMITTED.
import { describe, expect, it } from "vitest";
import { HttpEInvoiceProvider } from "../../server/services/einvoice-provider-http";
import { useHarness } from "./harness";
import { recordTestAppointment } from "./einvoice-appointment-fixture";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

async function readyInvoice() {
  const tenant = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100123456700003",
      legal_name: "Pearl Trading L.L.C.",
      address_street: "Office 1204, Al Saqr Tower",
      address_city: "Dubai",
      address_country: "AE",
      emirate: "dubai",
      trade_licence_no: "CN-1234567",
      trade_licence_authority: "Dubai Department of Economy and Tourism",
    },
  });
  const contact = await tenant.as.post(`/api/companies/${tenant.company.id}/customer-contacts`, {
    name: "Acme Gulf FZ-LLC",
    trnNumber: "100765432100003",
    address: "Building 7, Dubai Internet City",
    city: "Dubai",
    emirate: "dubai",
    country: "AE",
  });
  expect(contact.status, contact.text).toBeLessThan(300);
  const created = await tenant.as.post(`/api/companies/${tenant.company.id}/invoices`, {
    customerName: "Acme Gulf FZ-LLC",
    customerTrn: "100765432100003",
    contactId: contact.body.id,
    date: dubaiToday(),
    paymentTerms: "net30",
    lines: [{ description: "Consulting", quantity: 2, unitPrice: 500, vatRate: 5 }],
  });
  expect(created.status, created.text).toBe(200);
  const issued = await tenant.as.patch(`/api/invoices/${created.body.id}/status`, {
    status: "sent",
  });
  expect(issued.status, issued.text).toBe(200);
  const { storage } = await import("../../server/storage");
  const company = (await storage.getCompany(tenant.company.id))!;
  const invoice = (await storage.getInvoice(created.body.id, company.id))!;
  await recordTestAppointment(tenant, "http");
  return { invoice, company, actorId: tenant.user.id };
}

describe("T-645 HTTP refusals leave the invoice resendable", () => {
  it.each([
    [401, "PROVIDER_AUTH"],
    [402, "PROVIDER_ENDPOINT"],
  ])("final-attempt HTTP %i is failed/%s and a resend is accepted", async (status, code) => {
    const args = await readyInvoice();
    const { enqueueEInvoiceSubmission, runEInvoiceRetries } =
      await import("../../server/services/einvoice/workflow");
    const { EINVOICE_MAX_ATTEMPTS } = await import("../../server/services/einvoice-status");
    let httpStatus = status;
    const provider = new HttpEInvoiceProvider(
      {
        EINVOICE_ASP_BASE_URL: "https://asp.example.ae/v1",
        EINVOICE_ASP_API_KEY: "k",
      } as unknown as NodeJS.ProcessEnv,
      {
        fetch: (async () =>
          new Response(JSON.stringify({ message: "refused" }), {
            status: httpStatus,
          })) as unknown as typeof fetch,
      }
    );
    const now = new Date();
    const queued = await enqueueEInvoiceSubmission({ ...args, provider, now });
    expect(queued.ok, JSON.stringify(queued)).toBe(true);
    // Make the next run the final attempt.
    await h.sql("UPDATE einvoice_documents SET attempts = $1 WHERE invoice_id = $2", [
      EINVOICE_MAX_ATTEMPTS - 1,
      args.invoice.id,
    ]);
    await runEInvoiceRetries(now, () => provider);
    const [doc] = await h.sql(
      "SELECT status, last_error_code, next_retry_at, provider_message_id FROM einvoice_documents WHERE invoice_id = $1",
      [args.invoice.id]
    );
    expect(doc).toMatchObject({ status: "failed", last_error_code: code, next_retry_at: null });

    httpStatus = 200;
    const resend = await enqueueEInvoiceSubmission({ ...args, provider, now });
    expect(resend.ok, JSON.stringify(resend)).toBe(true);
  });
});
