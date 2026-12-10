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

async function queue(
  c: Awaited<ReturnType<typeof newCompany>>,
  provider: EInvoiceProvider,
  now: Date
) {
  const { enqueueEInvoiceSubmission } = await import("../../server/services/einvoice/workflow");
  const args = await issueInvoice(c);
  expect((await enqueueEInvoiceSubmission({ ...args, provider, now })).ok).toBe(true);
  return args.invoice.id;
}

async function doc(invoiceId: string) {
  const [row] = await h.sql(
    "SELECT status, attempts, provider_message_id, next_retry_at, submit_claimed_at, last_error_code FROM einvoice_documents WHERE invoice_id = $1",
    [invoiceId]
  );
  return row;
}

describe("T-1095 batched fair e-invoice sending", () => {
  it("takes one document per company before a second of any (round robin)", async () => {
    const now = new Date();
    const provider = fakeProvider();
    const a = await newCompany();
    const b = await newCompany();
    const a1 = await queue(a, provider, now);
    const a2 = await queue(a, provider, new Date(now.getTime() + 1));
    const b1 = await queue(b, provider, new Date(now.getTime() + 2));
    const { fairDueEInvoiceRetries } = await import("../../server/services/einvoice/store");
    const picked = await fairDueEInvoiceRetries(new Date(now.getTime() + 10_000), 2);
    expect(picked.map((d) => d.invoiceId).sort()).toEqual([a1, b1].sort());
    const all = await fairDueEInvoiceRetries(new Date(now.getTime() + 10_000), 50);
    expect(all.map((d) => d.invoiceId)).toHaveLength(3);
    expect(all[2].invoiceId).toBe(a2);
  });

  it("two runs at once send every document exactly once", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const now = new Date();
    const sent = new Map<string, number>();
    const provider = fakeProvider({
      submit: async ({ invoiceId, uuid }) => {
        sent.set(invoiceId, (sent.get(invoiceId) ?? 0) + 1);
        await new Promise((r) => setTimeout(r, 20));
        return { providerMessageId: uuid, status: "submitted" };
      },
    });
    const companies = [await newCompany(), await newCompany(), await newCompany()];
    const ids: string[] = [];
    for (const c of companies) {
      ids.push(await queue(c, provider, now));
      ids.push(await queue(c, provider, now));
    }
    const runs = await Promise.all([
      runWith(now, provider),
      runWith(new Date(now.getTime() + 5), provider),
    ]);
    // Documents left queued by the first test are sent too, once each.
    expect(runs.reduce((n, r) => n + r.submitted, 0)).toBe(sent.size);
    expect([...sent.values()].every((n) => n === 1)).toBe(true);
    for (const id of ids) {
      expect(sent.get(id)).toBe(1);
      expect((await doc(id)).status).toBe("submitted");
    }
  });

  it("a hung send frees its slot, the run returns, and a later run after the lease never sends it twice", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const now = new Date();
    const sent = new Map<string, number>();
    let release!: () => void;
    const hang = new Promise<void>((r) => (release = r));
    let hungId = "";
    const provider = fakeProvider({
      submit: async ({ invoiceId, uuid }) => {
        sent.set(invoiceId, (sent.get(invoiceId) ?? 0) + 1);
        if (invoiceId === hungId) await hang;
        return { providerMessageId: uuid, status: "submitted" };
      },
    });
    const a = await newCompany();
    const b = await newCompany();
    hungId = await queue(a, provider, now);
    const otherId = await queue(b, provider, now);
    const first = await runWith(now, provider, { itemTimeoutMs: 100 });
    expect(first.submitted).toBe(1); // the other company's document went through
    expect((await doc(otherId)).status).toBe("submitted");
    // The abandoned send still holds the claim. Past the 5 minute lease a new run must not send again.
    const { SUBMISSION_LEASE_MS } = await import("../../server/services/einvoice/store");
    const later = await runWith(new Date(now.getTime() + SUBMISSION_LEASE_MS + 1), provider);
    expect(later).toEqual({ attempted: 0, submitted: 0 });
    expect(sent.get(hungId)).toBe(1);
    release();
    await vi.waitFor(async () => expect((await doc(hungId)).status).toBe("submitted"), {
      timeout: 5000,
    });
    expect(sent.get(hungId)).toBe(1);
  });

  it("a rate-limited company stands down for the run and its other documents keep their attempts", async () => {
    const now = new Date();
    let calls = 0;
    const provider = fakeProvider({
      submit: async () => {
        calls++;
        return {
          providerMessageId: "",
          status: "failed",
          delivery: "delivery_failed",
          errorCode: "ACUBE_RATE_LIMITED",
        };
      },
    });
    const a = await newCompany();
    const first = await queue(a, provider, now);
    const second = await queue(a, provider, new Date(now.getTime() + 1));
    const third = await queue(a, provider, new Date(now.getTime() + 2));
    await runWith(new Date(now.getTime() + 10), provider, { concurrency: 1, perKeyLimit: 1 });
    expect(calls).toBe(1);
    expect((await doc(first)).attempts).toBe(1);
    expect((await doc(second)).attempts).toBe(0);
    expect((await doc(third)).attempts).toBe(0);
  });

  it("one failing document does not stop the others", async () => {
    const now = new Date();
    let failId = "";
    const provider = fakeProvider({
      submit: async ({ invoiceId, uuid }) => {
        if (invoiceId === failId) throw new Error("provider exploded");
        return { providerMessageId: uuid, status: "submitted" };
      },
    });
    const a = await newCompany();
    const b = await newCompany();
    failId = await queue(a, provider, now);
    const okId = await queue(b, provider, now);
    await runWith(now, provider);
    expect((await doc(okId)).status).toBe("submitted");
    expect((await doc(failId)).status).not.toBe("submitted");
  });
});

async function runWith(
  now: Date,
  provider: EInvoiceProvider,
  overrides: Record<string, number> = {}
) {
  const { runEInvoiceRetries } = await import("../../server/services/einvoice/workflow");
  return runEInvoiceRetries(now, () => provider, overrides);
}

describe("T-1095 backlog alert", () => {
  async function age(invoiceId: string, minutes: number) {
    await h.sql(
      "UPDATE einvoice_document_events SET created_at = now() - ($2 || ' minutes')::interval WHERE invoice_id = $1",
      [invoiceId, String(minutes)]
    );
  }

  it("counts queued, backing-off and stuck-claimed documents over 15 minutes, not those waiting on a person", async () => {
    const now = new Date();
    const provider = fakeProvider();
    const c = await newCompany();
    const overdue = await queue(c, provider, now);
    const outage = await queue(c, provider, now); // in backoff, next_retry_at in the future
    const claimed = await queue(c, provider, now);
    const person = await queue(c, provider, now); // no retry time: needs a person
    const fresh = await queue(c, provider, now);
    for (const id of [overdue, outage, claimed, person]) await age(id, 40);
    await age(overdue, 60);
    await age(fresh, 5);
    await h.sql(
      "UPDATE einvoice_documents SET status = 'failed', next_retry_at = now() + interval '30 minutes' WHERE invoice_id = $1",
      [outage]
    );
    await h.sql(
      "UPDATE einvoice_documents SET next_retry_at = NULL, submit_claimed_at = now() - interval '30 minutes' WHERE invoice_id = $1",
      [claimed]
    );
    await h.sql(
      "UPDATE einvoice_documents SET status = 'failed', next_retry_at = NULL, submit_claimed_at = NULL WHERE invoice_id = $1",
      [person]
    );
    const { einvoiceBacklog } = await import("../../server/services/einvoice/backlog-alert");
    const summary = await einvoiceBacklog(new Date());
    expect(summary.waiting).toBe(3);
    expect(summary.oldestMinutes).toBeGreaterThanOrEqual(59);
  });

  it("emails at most once an hour, with counts only, even when the send job is not running", async () => {
    const { runEInvoiceBacklogAlert, resetBacklogAlertState } =
      await import("../../server/services/einvoice/backlog-alert");
    resetBacklogAlertState();
    alerts.length = 0;
    const t = new Date();
    const first = await runEInvoiceBacklogAlert(t);
    expect(first.alerted).toBe(true);
    const again = await runEInvoiceBacklogAlert(new Date(t.getTime() + 30 * 60_000));
    expect(again.alerted).toBe(false);
    const later = await runEInvoiceBacklogAlert(new Date(t.getTime() + 61 * 60_000));
    expect(later.alerted).toBe(true);
    expect(alerts).toHaveLength(2);
    expect(String(alerts[0].note)).toMatch(
      /^\d+ e-invoices waiting over 15 minutes, oldest \d+ minutes$/
    );
  });
});
