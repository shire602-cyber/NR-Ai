import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { EInvoiceProvider } from "../../server/services/einvoice-provider";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

// T-1095: batched, fair e-invoice sending. Mock provider only; any non-local request fails the test.
const alerts: Array<Record<string, unknown>> = [];
vi.mock("../../server/services/monitoring", async (orig) => ({
  ...(await orig<typeof import("../../server/services/monitoring")>()),
  captureExceptionAndAlert: async (_e: unknown, ctx: Record<string, unknown>) => {
    alerts.push(ctx);
    return { status: "queued", outboxIds: [] };
  },
}));
vi.mock("../../server/services/ops-alerts", async (orig) => ({
  ...(await orig<typeof import("../../server/services/ops-alerts")>()),
  opsAlertPathActive: () => true,
}));

const h = useHarness();
const realFetch = globalThis.fetch;
beforeAll(() => {
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(typeof input === "object" && "url" in input ? input.url : input);
    if (!/^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])[:/]/.test(url)) {
      throw new Error(`Real network call blocked in test: ${url}`);
    }
    return realFetch(input, init);
  }) as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
});

async function newCompany() {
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
  return { tenant, contactId: contact.body.id as string };
}

async function issueInvoice(c: { tenant: Tenant; contactId: string }) {
  const { tenant } = c;
  const created = await tenant.as.post(`/api/companies/${tenant.company.id}/invoices`, {
    customerName: "Acme Gulf FZ-LLC",
    customerTrn: "100765432100003",
    contactId: c.contactId,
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
  return { invoice, company, actorId: tenant.user.id, tenant };
}

function fakeProvider(overrides: Partial<EInvoiceProvider> = {}): EInvoiceProvider {
  return {
    name: "mock",
    environment: "mock",
    capabilities: { submit: true, getStatus: true, receive: false, cancel: false },
    submit: async (payload) => ({ providerMessageId: payload.uuid, status: "submitted" }),
    getStatus: async (id) => ({ providerMessageId: id, status: "accepted" }),
    receive: async () => [],
    cancel: async (id) => ({ providerMessageId: id, status: "cancelled" }),
    parseWebhook: () => null,
    ...overrides,
  };
}

async function creditFor(c: Awaited<ReturnType<typeof newCompany>>, invoiceId: string) {
  const { tenant } = c;
  const issued = await tenant.as.post(
    `/api/companies/${tenant.company.id}/invoices/${invoiceId}/credit-note`,
    {}
  );
  expect(issued.status, issued.text).toBe(201);
  const { storage } = await import("../../server/storage");
  const company = (await storage.getCompany(tenant.company.id))!;
  return {
    invoice: (await storage.getInvoice(issued.body.id, company.id))!,
    company,
    actorId: tenant.user.id,
  };
}

async function doc(invoiceId: string) {
  const [row] = await h.sql(
    "SELECT status, attempts, provider_message_id, next_retry_at, submit_claimed_at, last_error_code FROM einvoice_documents WHERE invoice_id = $1",
    [invoiceId]
  );
  return row;
}

// T-1103 stage 1: these state the wanted behaviour and FAIL on the T-1095 base, proving that today
// a credit note is sent whatever happened to its invoice.
describe("T-1103 credit note waits for its invoice", () => {
  async function setup(invoiceState: "pending" | "rejected" | "never") {
    const now = new Date();
    const sent: Array<{ number: string; xml: string }> = [];
    const provider = fakeProvider({
      submit: async (s) => {
        sent.push({ number: s.invoiceNumber, xml: s.xml });
        return { providerMessageId: s.uuid, status: "submitted" };
      },
    });
    const c = await newCompany();
    const inv = await issueInvoice(c);
    const { enqueueEInvoiceSubmission, runEInvoiceRetries } =
      await import("../../server/services/einvoice/workflow");
    if (invoiceState !== "never") {
      expect((await enqueueEInvoiceSubmission({ ...inv, provider, now })).ok).toBe(true);
    }
    if (invoiceState === "rejected") {
      await h.sql(
        "UPDATE einvoice_documents SET status = 'rejected', next_retry_at = NULL WHERE invoice_id = $1",
        [inv.invoice.id]
      );
    }
    const credit = await creditFor(c, inv.invoice.id);
    const queuedCredit = await enqueueEInvoiceSubmission({
      ...credit,
      provider,
      now: new Date(now.getTime() + 1),
    });
    expect(queuedCredit.ok, JSON.stringify(queuedCredit)).toBe(true);
    // Make the invoice's own queued row (state "pending") the only thing ahead of the note.
    if (invoiceState === "pending")
      await h.sql(
        "UPDATE einvoice_documents SET next_retry_at = now() + interval '1 day' WHERE invoice_id = $1",
        [inv.invoice.id]
      );
    await runEInvoiceRetries(new Date(now.getTime() + 10_000), () => provider);
    return { sent, inv, credit };
  }

  it("holds the note while its invoice is still waiting to be accepted", async () => {
    const { sent, credit } = await setup("pending");
    expect(sent.map((s) => s.number)).not.toContain(credit.invoice.number);
    expect((await doc(credit.invoice.id)).attempts).toBe(0);
  });

  it("keeps the note held, with a clear reason, when the invoice was rejected", async () => {
    const { sent, credit } = await setup("rejected");
    expect(sent.map((s) => s.number)).not.toContain(credit.invoice.number);
    expect((await doc(credit.invoice.id)).last_error_code).toBe("EINVOICE_PRECEDING_NOT_ACCEPTED");
  });

  it("an invoice that was never e-invoiced does not block the note for ever", async () => {
    const { sent, credit } = await setup("never");
    expect(sent.map((s) => s.number)).toContain(credit.invoice.number);
  });
});
