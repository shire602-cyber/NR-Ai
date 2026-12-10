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

type OriginalState =
  | "pending"
  | "rejected"
  | "never"
  | "notQueued"
  | "delivered"
  | "accepted"
  | "providerRejected"
  | "withdrawn"
  | "sendingError"
  | "deliveryError"
  | "actionRequired"
  | "sendingFailed"
  | "nullRow"
  | "preTrackRow"
  | "voidUnsent"
  | "voidDelivered";

const OVERRIDES: Record<string, string> = {
  pending: "next_retry_at = now() + interval '1 day'",
  rejected: "status = 'rejected', delivery_status = 'rejected', next_retry_at = NULL",
  notQueued: "status = 'generated', next_retry_at = NULL",
  delivered:
    "status = 'submitted', delivery_status = 'delivered', provider_message_id = 'p-1', next_retry_at = NULL",
  accepted:
    "status = 'accepted', delivery_status = 'delivered', provider_status = 'accepted', provider_message_id = 'p-1', next_retry_at = NULL",
  // A-Cube's "rejected" is the receiving access point's status, not proof the buyer decided.
  providerRejected:
    "status = 'rejected', delivery_status = 'rejected', provider_status = 'rejected', provider_message_id = 'p-1', next_retry_at = NULL",
  withdrawn:
    "status = 'rejected', delivery_status = 'rejected', provider_status = 'withdrawn', provider_message_id = 'p-1', next_retry_at = NULL",
  sendingError:
    "status = 'submitted', delivery_status = 'delivery_failed', provider_status = 'sending_error', provider_message_id = 'p-1', next_retry_at = NULL",
  deliveryError:
    "status = 'submitted', delivery_status = 'delivery_failed', provider_status = 'delivery_error', provider_message_id = 'p-1', next_retry_at = NULL",
  actionRequired:
    "status = 'submitted', delivery_status = 'delivery_failed', provider_status = 'action_required', provider_message_id = 'p-1', next_retry_at = NULL",
  // Rows as the real paths leave them: delivery and provider status NULL (invoice-posting reset,
  // first send failing its pre-send checks) and a pre-0116 row that has a provider id only.
  sendingFailed:
    "status = 'submitted', delivery_status = 'sending', provider_status = 'sending_failed', provider_message_id = 'p-1', next_retry_at = NULL",
  nullRow:
    "status = 'generated', delivery_status = NULL, provider_status = NULL, reporting_status = NULL, next_retry_at = NULL",
  preTrackRow:
    "status = 'submitted', delivery_status = NULL, provider_status = NULL, provider_message_id = 'p-1', next_retry_at = NULL",
  voidUnsent: "next_retry_at = NULL, status = 'failed'",
  voidDelivered:
    "status = 'accepted', delivery_status = 'delivered', provider_message_id = 'p-1', next_retry_at = NULL",
};

async function setup(state: OriginalState, opts: { run?: boolean } = {}) {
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
  const wf = await import("../../server/services/einvoice/workflow");
  if (state !== "never") {
    expect((await wf.enqueueEInvoiceSubmission({ ...inv, provider, now })).ok).toBe(true);
    await h.sql(`UPDATE einvoice_documents SET ${OVERRIDES[state]} WHERE invoice_id = $1`, [
      inv.invoice.id,
    ]);
  }
  // The app refuses a credit note on a voided invoice, so the void comes after the note is issued.
  const credit = await creditFor(c, inv.invoice.id);
  if (state.startsWith("void"))
    await h.sql("UPDATE invoices SET status = 'void' WHERE id = $1", [inv.invoice.id]);
  const queued = await wf.enqueueEInvoiceSubmission({
    ...credit,
    provider,
    now: new Date(now.getTime() + 1),
  });
  expect(queued.ok, JSON.stringify(queued)).toBe(true);
  const run = () => wf.runEInvoiceRetries(new Date(now.getTime() + 10_000), () => provider);
  if (opts.run !== false) await run();
  return { sent, inv, credit, c, provider, run, now, wf };
}

const sentNumbers = (r: { sent: Array<{ number: string }> }) => r.sent.map((s) => s.number);

describe("T-1103 credit note waits for its invoice", () => {
  it("holds the note while its invoice is still waiting, spends no attempt and never rewrites the row", async () => {
    const r = await setup("pending");
    expect(sentNumbers(r)).not.toContain(r.credit.invoice.number);
    const before = await h.sql(
      "SELECT attempts, updated_at FROM einvoice_documents WHERE invoice_id = $1",
      [r.credit.invoice.id]
    );
    await r.run();
    await r.run();
    const after = await h.sql(
      "SELECT attempts, updated_at FROM einvoice_documents WHERE invoice_id = $1",
      [r.credit.invoice.id]
    );
    expect(after[0].attempts).toBe(0);
    expect(after[0].updated_at).toEqual(before[0].updated_at);
    const { loadPrecedingHold } = await import("../../server/services/einvoice/credit-hold");
    const { db } = await import("../../server/db");
    expect(await loadPrecedingHold(db, r.credit.company.id, r.credit.invoice.id)).toMatchObject({
      code: "EINVOICE_PRECEDING_PENDING",
      invoiceNumber: r.inv.invoice.number,
    });
  });

  it("then sends itself, once, when the invoice is delivered", async () => {
    const r = await setup("pending");
    await h.sql(`UPDATE einvoice_documents SET ${OVERRIDES.delivered} WHERE invoice_id = $1`, [
      r.inv.invoice.id,
    ]);
    await r.run();
    expect(sentNumbers(r)).toEqual([r.credit.invoice.number]);
    expect(r.sent[0].xml).toContain(r.inv.invoice.number);
    await r.run();
    expect(r.sent).toHaveLength(1);
  });

  it.each([
    ["rejected", "EINVOICE_PRECEDING_REJECTED"],
    ["notQueued", "EINVOICE_PRECEDING_NOT_SENT"],
    ["nullRow", "EINVOICE_PRECEDING_NOT_SENT"],
    ["preTrackRow", "EINVOICE_PRECEDING_PENDING"],
    ["providerRejected", "EINVOICE_PRECEDING_NEEDS_REVIEW"],
    ["withdrawn", "EINVOICE_PRECEDING_NEEDS_REVIEW"],
    ["sendingError", "EINVOICE_PRECEDING_NEEDS_REVIEW"],
    ["deliveryError", "EINVOICE_PRECEDING_NEEDS_REVIEW"],
    ["actionRequired", "EINVOICE_PRECEDING_NEEDS_REVIEW"],
    ["sendingFailed", "EINVOICE_PRECEDING_RETRYING"],
    ["voidUnsent", "EINVOICE_PRECEDING_VOID"],
  ] as const)("holds with a clear reason when the invoice is %s", async (state, code) => {
    const r = await setup(state);
    expect(sentNumbers(r)).not.toContain(r.credit.invoice.number);
    const { loadPrecedingHold } = await import("../../server/services/einvoice/credit-hold");
    const { db } = await import("../../server/db");
    expect((await loadPrecedingHold(db, r.credit.company.id, r.credit.invoice.id))?.code).toBe(
      code
    );
  });

  it.each(["never", "delivered", "accepted", "voidDelivered"] as const)(
    "sends the note when the invoice is %s",
    async (state) => {
      const r = await setup(state);
      expect(sentNumbers(r)).toContain(r.credit.invoice.number);
    }
  );

  it("a direct send (submitAndPersist) obeys the hold and queues without sending", async () => {
    const r = await setup("pending", { run: false });
    const res = await r.wf.submitAndPersist({
      ...r.credit,
      provider: r.provider,
      now: new Date(r.now.getTime() + 10_000),
    });
    expect(res.ok).toBe(false);
    expect(r.sent).toHaveLength(0);
  });

  it("a note that already tried the provider is never held", async () => {
    const r = await setup("pending", { run: false });
    await h.sql("UPDATE einvoice_documents SET attempts = 1 WHERE invoice_id = $1", [
      r.credit.invoice.id,
    ]);
    await r.run();
    expect(sentNumbers(r)).toContain(r.credit.invoice.number);
  });

  it("held notes do not crowd the batch or the alert", async () => {
    const r = await setup("pending", { run: false });
    const other = await newCompany();
    const { enqueueEInvoiceSubmission } = await import("../../server/services/einvoice/workflow");
    const plain = await issueInvoice(other);
    await enqueueEInvoiceSubmission({
      ...plain,
      provider: r.provider,
      now: new Date(r.now.getTime() + 2),
    });
    const { fairDueEInvoiceRetries } = await import("../../server/services/einvoice/store");
    const picked = await fairDueEInvoiceRetries(new Date(r.now.getTime() + 10_000), 1);
    expect(picked.map((d) => d.invoiceId)).not.toContain(r.credit.invoice.id);
    await h.sql(
      "UPDATE einvoice_document_events SET created_at = now() - interval '2 hours' WHERE invoice_id = $1",
      [r.credit.invoice.id]
    );
    await h.sql(
      "UPDATE einvoice_documents SET created_at = now() - interval '2 hours' WHERE invoice_id = $1",
      [r.credit.invoice.id]
    );
    const { einvoiceBacklog } = await import("../../server/services/einvoice/backlog-alert");
    const summary = await einvoiceBacklog(new Date());
    const before = summary.waiting;
    await h.sql(`UPDATE einvoice_documents SET ${OVERRIDES.delivered} WHERE invoice_id = $1`, [
      r.inv.invoice.id,
    ]);
    expect((await einvoiceBacklog(new Date())).waiting).toBe(before + 1);
  });

  it("a note held because its invoice needs review IS counted by the backlog alert", async () => {
    const r = await setup("providerRejected", { run: false });
    await h.sql(
      "UPDATE einvoice_document_events SET created_at = now() - interval '2 hours' WHERE invoice_id = $1",
      [r.credit.invoice.id]
    );
    await h.sql(
      "UPDATE einvoice_documents SET created_at = now() - interval '2 hours' WHERE invoice_id = $1",
      [r.credit.invoice.id]
    );
    const { einvoiceBacklog } = await import("../../server/services/einvoice/backlog-alert");
    const before = (await einvoiceBacklog(new Date())).waiting;
    await h.sql(
      "UPDATE einvoice_documents SET status = 'submitted', delivery_status = 'delivered' WHERE invoice_id = $1",
      [r.inv.invoice.id]
    );
    expect((await einvoiceBacklog(new Date())).waiting).toBe(before);
    expect(before).toBeGreaterThanOrEqual(1);
  });

  it("the TS twin of the release rule agrees with the SQL", async () => {
    const { originalReleasesNote } = await import("../../server/services/einvoice/credit-hold");
    expect(
      originalReleasesNote({ deliveryStatus: null, providerStatus: null, status: "generated" })
    ).toBe(false);
    expect(
      originalReleasesNote({
        deliveryStatus: "delivered",
        providerStatus: null,
        status: "submitted",
      })
    ).toBe(true);
    expect(
      originalReleasesNote({ deliveryStatus: null, providerStatus: "rejected", status: "rejected" })
    ).toBe(false);
    expect(
      originalReleasesNote({ deliveryStatus: null, providerStatus: null, status: "accepted" })
    ).toBe(true);
  });

  it("the status view and the list pills carry the hold", async () => {
    const r = await setup("pending", { run: false });
    const { einvoiceStatusView } = await import("../../server/services/einvoice/status-view");
    const { listCompliancePills } = await import("../../server/services/einvoice/compliance-pills");
    const view = await einvoiceStatusView(r.credit.invoice, r.credit.company);
    expect(view.hold?.invoiceNumber).toBe(r.inv.invoice.number);
    await h.sql(
      "UPDATE companies SET einvoice_scope = 'b2b', einvoice_go_live_date = '2020-01-01' WHERE id = $1",
      [r.credit.company.id]
    );
    const { storage } = await import("../../server/storage");
    const pills = await listCompliancePills((await storage.getCompany(r.credit.company.id))!);
    expect(pills.items.find((p) => p.invoiceId === r.credit.invoice.id)?.hold?.code).toBe(
      "EINVOICE_PRECEDING_PENDING"
    );
  });
});
