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

describe("T-709 HTTP 409 after an ambiguous attempt", () => {
  function httpProvider(fetchImpl: unknown) {
    return new HttpEInvoiceProvider(
      {
        EINVOICE_ASP_BASE_URL: "https://asp.example.ae/v1",
        EINVOICE_ASP_API_KEY: "k",
      } as unknown as NodeJS.ProcessEnv,
      { fetch: fetchImpl as typeof fetch }
    );
  }
  const conflict = (async () =>
    new Response(JSON.stringify({ message: "duplicate" }), { status: 409 })) as unknown;
  const timeout = (async () => {
    throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
  }) as unknown;

  it("a 409 right after a timeout is needs_link, not rejected", async () => {
    const args = await readyInvoice();
    const { enqueueEInvoiceSubmission, runEInvoiceRetries } =
      await import("../../server/services/einvoice/workflow");
    let current = httpProvider(timeout);
    const now = new Date();
    const queued = await enqueueEInvoiceSubmission({ ...args, provider: current, now });
    expect(queued.ok, JSON.stringify(queued)).toBe(true);
    await runEInvoiceRetries(new Date(now.getTime() + 500), () => current);
    const [first] = await h.sql(
      "SELECT status, last_error_code, attempts FROM einvoice_documents WHERE invoice_id = $1",
      [args.invoice.id]
    );
    expect(first.last_error_code).toBe("TRANSPORT_ERROR");
    current = httpProvider(conflict);
    await h.sql("UPDATE einvoice_documents SET next_retry_at = $1 WHERE invoice_id = $2", [
      new Date(now.getTime() - 1000),
      args.invoice.id,
    ]);
    await runEInvoiceRetries(new Date(now.getTime() + 1000), () => current);
    const [doc] = await h.sql(
      "SELECT delivery_status, last_error_code FROM einvoice_documents WHERE invoice_id = $1",
      [args.invoice.id]
    );
    expect(doc).toMatchObject({
      delivery_status: "needs_link",
      last_error_code: "EINVOICE_NEEDS_LINK",
    });
  });

  it("a first-attempt 409 stays a rejection", async () => {
    const args = await readyInvoice();
    const { enqueueEInvoiceSubmission } = await import("../../server/services/einvoice/workflow");
    const provider = httpProvider(conflict);
    await enqueueEInvoiceSubmission({ ...args, provider, now: new Date() });
    const [doc] = await h.sql(
      "SELECT delivery_status FROM einvoice_documents WHERE invoice_id = $1",
      [args.invoice.id]
    );
    expect(doc.delivery_status).not.toBe("needs_link");
  });
});
