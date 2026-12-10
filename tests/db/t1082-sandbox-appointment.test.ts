import { describe, expect, it } from "vitest";
import type { EInvoiceProvider } from "../../server/services/einvoice-provider";
import { useHarness, type Tenant } from "./harness";
import { recordTestAppointment } from "./einvoice-appointment-fixture";
import { dubaiToday } from "../helpers/dates";

// T-1082: A-Cube sandbox sends need no EmaraTax appointment; production and every unproven case
// keep the appointment gate. Fake providers only, so nothing reaches a real A-Cube endpoint.

const h = useHarness();

async function readyInvoice(invoiceFields: Record<string, unknown> = {}) {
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
    ...invoiceFields,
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

/** A fake A-Cube provider that counts every POST it is asked to make. */
function countingProvider(overrides: Partial<EInvoiceProvider> = {}) {
  let posts = 0;
  const provider: EInvoiceProvider = {
    name: "acube",
    environment: "sandbox",
    requiresLegalEntity: true,
    sandboxEndpoint: true,
    capabilities: { submit: true, getStatus: true, receive: false, cancel: false },
    submit: async (payload) => {
      posts += 1;
      return { providerMessageId: payload.uuid, status: "submitted" };
    },
    getStatus: async (id) => ({ providerMessageId: id, status: "accepted" }),
    receive: async () => [],
    cancel: async (id) => ({ providerMessageId: id, status: "cancelled" }),
    parseWebhook: () => null,
    ...overrides,
  } as EInvoiceProvider;
  return { provider, posts: () => posts };
}

async function storedDocument(invoiceId: string) {
  const [row] = await h.sql(
    `SELECT d.status, d.provider_message_id, i.einvoice_submitted_at
    FROM einvoice_documents AS d JOIN invoices AS i ON d.invoice_id = i.id
    WHERE d.invoice_id = $1`,
    [invoiceId]
  );
  return row;
}

/** Select A-Cube for the company with a legal entity in the given environment. */
async function selectPartner(
  tenant: Tenant,
  environment: "sandbox" | "production",
  status = "active"
) {
  const companyId = tenant.company.id;
  await h.sql("UPDATE companies SET einvoice_partner = 'acube' WHERE id = $1", [companyId]);
  await h.sql(
    "INSERT INTO einvoice_legal_entities (company_id, provider, environment, tin, status) VALUES ($1, 'acube', $2, '1001234567', $3)",
    [companyId, environment, status]
  );
}

async function workflow() {
  return import("../../server/services/einvoice/workflow");
}

/**
 * The worker is global across tenants, and earlier tests in this file leave queued rows behind.
 * Only this company's documents reach the provider under test; everyone else's get an inert
 * provider that never matches (claim rejects a provider-name mismatch), so their posts are never
 * counted here.
 */
function onlyFor(companyId: string, provider: EInvoiceProvider) {
  const inert = countingProvider({
    name: "inert",
    environment: "mock",
    sandboxEndpoint: undefined,
  }).provider;
  return (doc: { companyId: string }) => (doc.companyId === companyId ? provider : inert);
}

describe("T-1082 A-Cube sandbox sends bypass only the appointment gate", () => {
  it("T-1082 a: sandbox with no appointment row enqueues, posts once, and writes no appointment", async () => {
    const args = await readyInvoice();
    await selectPartner(args.tenant, "sandbox");
    const { enqueueEInvoiceSubmission, runEInvoiceRetries } = await workflow();
    const now = new Date();
    const sandbox = countingProvider();

    const queued = await enqueueEInvoiceSubmission({ ...args, provider: sandbox.provider, now });
    expect(queued.ok, JSON.stringify(queued)).toBe(true);
    // Re-enqueueing a queued document goes through the already-queued gate (workflow ~391).
    const again = await enqueueEInvoiceSubmission({ ...args, provider: sandbox.provider, now });
    expect(again.ok, JSON.stringify(again)).toBe(true);

    await runEInvoiceRetries(now, onlyFor(args.company.id, sandbox.provider));
    expect(sandbox.posts()).toBe(1);
    const rows = await h.sql("SELECT 1 FROM einvoice_asp_appointments WHERE company_id = $1", [
      args.company.id,
    ]);
    expect(rows).toHaveLength(0);
  });

  it("T-1082 b: production with no appointment is refused at enqueue and never posts", async () => {
    const args = await readyInvoice();
    await selectPartner(args.tenant, "production");
    const { enqueueEInvoiceSubmission, runEInvoiceRetries } = await workflow();
    const now = new Date();
    // Only the environment differs from a sandbox send: sandboxEndpoint stays true on purpose.
    const production = countingProvider({ environment: "production" });

    const refused = await enqueueEInvoiceSubmission({
      ...args,
      provider: production.provider,
      now,
    });
    expect(refused).toMatchObject({
      ok: false,
      status: 409,
      code: "EINVOICE_APPOINTMENT_REQUIRED",
    });
    await runEInvoiceRetries(now, onlyFor(args.company.id, production.provider));
    expect(production.posts()).toBe(0);
  });

  it("T-1082 c: sandbox environment without a proven sandboxEndpoint is refused and never posts", async () => {
    const args = await readyInvoice();
    await selectPartner(args.tenant, "sandbox");
    const { enqueueEInvoiceSubmission, runEInvoiceRetries } = await workflow();
    const now = new Date();
    const unproven = countingProvider({ sandboxEndpoint: undefined });

    const refused = await enqueueEInvoiceSubmission({ ...args, provider: unproven.provider, now });
    expect(refused).toMatchObject({
      ok: false,
      status: 409,
      code: "EINVOICE_APPOINTMENT_REQUIRED",
    });
    await runEInvoiceRetries(now, onlyFor(args.company.id, unproven.provider));
    expect(unproven.posts()).toBe(0);
  });

  it("T-1082 d: a document queued in sandbox never posts once the provider is production", async () => {
    const args = await readyInvoice();
    await selectPartner(args.tenant, "sandbox");
    const { enqueueEInvoiceSubmission, runEInvoiceRetries } = await workflow();
    const now = new Date();
    const sandbox = countingProvider();
    expect((await enqueueEInvoiceSubmission({ ...args, provider: sandbox.provider, now })).ok).toBe(
      true
    );
    await h.sql(
      "INSERT INTO einvoice_legal_entities (company_id, provider, environment, tin, status) VALUES ($1, 'acube', 'production', '1001234567', 'active')",
      [args.company.id]
    );
    const production = countingProvider({ environment: "production", sandboxEndpoint: undefined });

    // Whatever this returns, the worker below must not post to production.
    await enqueueEInvoiceSubmission({ ...args, provider: production.provider, now });
    await runEInvoiceRetries(now, onlyFor(args.company.id, production.provider));
    expect(production.posts()).toBe(0);
    expect(sandbox.posts()).toBe(0);
    const doc = await storedDocument(args.invoice.id);
    expect(doc.provider_message_id).toBeNull();
    expect(doc.einvoice_submitted_at).toBeNull();
    const { companyProviderConfiguration } =
      await import("../../server/services/einvoice/providers/company-provider");
    expect(
      await companyProviderConfiguration(args.company.id, "acube", {
        environment: "sandbox",
        env: { ACUBE_ENV: "production" } as NodeJS.ProcessEnv,
      })
    ).toBeNull();
  });

  it("T-1082 d (with an active production appointment): still zero production posts", async () => {
    const args = await readyInvoice();
    await selectPartner(args.tenant, "sandbox");
    const { enqueueEInvoiceSubmission, runEInvoiceRetries } = await workflow();
    const now = new Date();
    const sandbox = countingProvider();
    expect((await enqueueEInvoiceSubmission({ ...args, provider: sandbox.provider, now })).ok).toBe(
      true
    );
    await h.sql(
      "INSERT INTO einvoice_legal_entities (company_id, provider, environment, tin, status) VALUES ($1, 'acube', 'production', '1001234567', 'active')",
      [args.company.id]
    );
    await recordTestAppointment(args.tenant, "acube");
    const production = countingProvider({ environment: "production", sandboxEndpoint: undefined });

    await enqueueEInvoiceSubmission({ ...args, provider: production.provider, now });
    await runEInvoiceRetries(now, onlyFor(args.company.id, production.provider));
    expect(production.posts()).toBe(0);
    expect(sandbox.posts()).toBe(0);
    expect((await storedDocument(args.invoice.id)).provider_message_id).toBeNull();
  });

  it("T-1082 e: a sandbox send with a revoked appointment row is refused at enqueue", async () => {
    const args = await readyInvoice();
    await selectPartner(args.tenant, "sandbox");
    await recordTestAppointment(args.tenant, "acube");
    const { revokeAppointment } =
      await import("../../server/services/einvoice-appointment.service");
    await revokeAppointment({
      companyId: args.company.id,
      provider: "acube",
      userId: args.tenant.user.id,
    });
    const { enqueueEInvoiceSubmission, runEInvoiceRetries } = await workflow();
    const now = new Date();
    const sandbox = countingProvider();

    const refused = await enqueueEInvoiceSubmission({ ...args, provider: sandbox.provider, now });
    expect(refused).toMatchObject({
      ok: false,
      status: 409,
      code: "EINVOICE_APPOINTMENT_REQUIRED",
    });
    await runEInvoiceRetries(now, onlyFor(args.company.id, sandbox.provider));
    expect(sandbox.posts()).toBe(0);
  });

  it("T-1082 e: a sandbox document queued before its appointment is revoked never posts", async () => {
    const args = await readyInvoice();
    await selectPartner(args.tenant, "sandbox");
    const { enqueueEInvoiceSubmission, runEInvoiceRetries } = await workflow();
    const now = new Date();
    const sandbox = countingProvider();
    expect((await enqueueEInvoiceSubmission({ ...args, provider: sandbox.provider, now })).ok).toBe(
      true
    );
    await recordTestAppointment(args.tenant, "acube");
    const { revokeAppointment } =
      await import("../../server/services/einvoice-appointment.service");
    await revokeAppointment({
      companyId: args.company.id,
      provider: "acube",
      userId: args.tenant.user.id,
    });

    await runEInvoiceRetries(now, onlyFor(args.company.id, sandbox.provider));
    expect(sandbox.posts()).toBe(0);
    expect((await storedDocument(args.invoice.id)).provider_message_id).toBeNull();
  });

  it("T-1082 f: a sandbox send is still refused when the sandbox legal entity is not active", async () => {
    const args = await readyInvoice();
    await selectPartner(args.tenant, "sandbox", "pending");
    const { enqueueEInvoiceSubmission, runEInvoiceRetries } = await workflow();
    const now = new Date();
    const sandbox = countingProvider();

    const refused = await enqueueEInvoiceSubmission({
      ...args,
      provider: sandbox.provider,
      now,
    }).then(
      () => null,
      (err: unknown) => err
    );
    expect(refused).toMatchObject({ code: "EINVOICE_LEGAL_ENTITY_NOT_ACTIVE" });
    await runEInvoiceRetries(now, onlyFor(args.company.id, sandbox.provider));
    expect(sandbox.posts()).toBe(0);
  });

  it("T-1082 g: a sandbox document is blocked at the worker when the provider loses its sandbox endpoint", async () => {
    const args = await readyInvoice();
    await selectPartner(args.tenant, "sandbox");
    const { enqueueEInvoiceSubmission, runEInvoiceRetries } = await workflow();
    const now = new Date();
    const sandbox = countingProvider();
    expect((await enqueueEInvoiceSubmission({ ...args, provider: sandbox.provider, now })).ok).toBe(
      true
    );
    const unproven = countingProvider({ sandboxEndpoint: false });

    await runEInvoiceRetries(now, onlyFor(args.company.id, unproven.provider));
    expect(unproven.posts()).toBe(0);
    expect(sandbox.posts()).toBe(0);
    const [row] = await h.sql(
      "SELECT last_error_code, provider_message_id FROM einvoice_documents WHERE invoice_id = $1",
      [args.invoice.id]
    );
    expect(row.last_error_code).toBe("EINVOICE_APPOINTMENT_REQUIRED");
    expect(row.provider_message_id).toBeNull();
  });
});
