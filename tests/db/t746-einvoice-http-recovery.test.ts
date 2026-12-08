// T-709 / T-746: an HTTP-adapter e-invoice that may already be at the ASP must never be silently
// resent, and the operator has two ways out of needs_link that transmit nothing:
//  - a 409 after an ambiguous (timed-out) attempt links the id the 409 names, or holds for linking;
//  - 5xx / timeouts until the retry budget is spent hold the document (sticky "may have landed");
//  - 408/429 are "not processed": retryable and resendable;
//  - three not-found polls over more than 24h hold a submitted document (DOC_MISSING);
//  - POST /einvoice/link verifies the id with a read-only status lookup, POST /einvoice/release
//    makes a held document an ordinary failed one.
import { describe, expect, it, vi } from "vitest";
import { HttpEInvoiceProvider } from "../../server/services/einvoice-provider-http";
import { useHarness, type Tenant } from "./harness";
import { recordTestAppointment } from "./einvoice-appointment-fixture";
import { dubaiToday } from "../helpers/dates";

// The route stage resolves the pinned provider through getCompanyEInvoiceProvider. The HTTP adapter
// is not a company-selectable provider, so that one seam is stubbed with a scripted adapter; the
// adapter itself, the workflow, the store and the routes are real.
const state = vi.hoisted(() => ({ provider: null as unknown }));
vi.mock("../../server/services/einvoice/providers/company-provider", async (importOriginal) => ({
  ...(await importOriginal<
    typeof import("../../server/services/einvoice/providers/company-provider")
  >()),
  getCompanyEInvoiceProvider: async () => state.provider,
}));

const h = useHarness();

type Call = { method: string; url: string };
type Script = (call: Call, n: number) => Response | Promise<Response>;

const json = (status: number, body: unknown = { message: "x" }) =>
  new Response(JSON.stringify(body), { status });
const timeout = () => {
  throw Object.assign(new Error("The operation was aborted"), { name: "AbortError" });
};

/** A real HttpEInvoiceProvider whose network is a script; `calls` records every request. */
function scripted(script: Script) {
  const calls: Call[] = [];
  const provider = new HttpEInvoiceProvider(
    { EINVOICE_ASP_BASE_URL: "https://asp.example.ae/v1", EINVOICE_ASP_API_KEY: "k" } as never,
    {
      fetch: (async (url: string, init?: RequestInit) => {
        const call = { method: init?.method ?? "GET", url: String(url) };
        calls.push(call);
        return script(call, calls.filter((c) => c.method === call.method).length);
      }) as unknown as typeof fetch,
    }
  );
  return { provider, calls, posts: () => calls.filter((c) => c.method === "POST").length };
}

async function readyInvoice() {
  const tenant = await h.createTenant({
    emailVerified: true,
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
  return { tenant, invoice, company, actorId: tenant.user.id };
}

async function stored(invoiceId: string) {
  const [row] = await h.sql(
    `SELECT d.status, i.einvoice_status, d.attempts, d.delivery_status, d.last_error_code,
       d.next_retry_at AT TIME ZONE 'UTC' AS next_retry_at,
       d.provider_message_id, i.einvoice_provider_message_id,
       d.validation->'submission'->>'mayHaveLanded' AS may_have_landed,
       d.validation->'submission'->>'notFoundPolls' AS not_found_polls,
       d.validation->'submission'->>'previousProviderMessageId' AS previous_id
     FROM einvoice_documents AS d JOIN invoices AS i ON d.invoice_id = i.id
     WHERE d.invoice_id = $1`,
    [invoiceId]
  );
  return row;
}

type Ready = Awaited<ReturnType<typeof readyInvoice>>;

/** Queue the invoice and stop every other test's leftover retries from running with this script. */
async function queue(args: Ready, provider: HttpEInvoiceProvider, now = new Date()) {
  const { enqueueEInvoiceSubmission } = await import("../../server/services/einvoice/workflow");
  const queued = await enqueueEInvoiceSubmission({
    invoice: args.invoice,
    company: args.company,
    actorId: args.actorId,
    provider,
    now,
  });
  expect(queued.ok, JSON.stringify(queued)).toBe(true);
  await h.sql("UPDATE einvoice_documents SET next_retry_at = NULL WHERE invoice_id <> $1", [
    args.invoice.id,
  ]);
  return now;
}

/** Run the retry worker at each due time until the document has no retry scheduled. */
async function drive(args: Ready, provider: HttpEInvoiceProvider, start: Date, maxRuns = 10) {
  const { runEInvoiceRetries } = await import("../../server/services/einvoice/workflow");
  let now = start;
  for (let run = 0; run < maxRuns; run++) {
    await runEInvoiceRetries(now, () => provider);
    const row = await stored(args.invoice.id);
    if (!row.next_retry_at) return row;
    now = new Date(row.next_retry_at);
  }
  throw new Error("the document is still scheduled for retry");
}

/** One due run, then the stored row. */
async function runOnce(args: Ready, provider: HttpEInvoiceProvider, now: Date) {
  const { runEInvoiceRetries } = await import("../../server/services/einvoice/workflow");
  await runEInvoiceRetries(now, () => provider);
  return stored(args.invoice.id);
}

/** A needs_link document: the first attempt timed out, the retry got a 409 naming no document. */
async function heldForLinking(args: Ready) {
  const s = scripted((_c, n) => (n === 1 ? timeout() : json(409, { message: "duplicate" })));
  const now = await queue(args, s.provider);
  const first = await runOnce(args, s.provider, now);
  expect(first.delivery_status).toBe("delivery_failed");
  const held = await runOnce(args, s.provider, new Date(first.next_retry_at));
  expect(held).toMatchObject({ delivery_status: "needs_link", may_have_landed: "true" });
  return held;
}

async function reloaded(args: Ready) {
  const { storage } = await import("../../server/storage");
  return (await storage.getInvoice(args.invoice.id, args.company.id))!;
}

describe("T-709 ambiguous attempts and a 409", () => {
  it("a timeout then a 409 without an id holds the document for linking (needs_link)", async () => {
    const args = await readyInvoice();
    const s = scripted((_c, n) => (n === 1 ? timeout() : json(409, { message: "duplicate" })));
    const now = await queue(args, s.provider);

    const first = await runOnce(args, s.provider, now);
    expect(first).toMatchObject({
      status: "failed",
      delivery_status: "delivery_failed",
      last_error_code: "TRANSPORT_ERROR",
      may_have_landed: "true",
    });
    expect(first.next_retry_at).toBeTruthy();

    const second = await runOnce(args, s.provider, new Date(first.next_retry_at));
    expect(second).toMatchObject({
      status: "submitted",
      einvoice_status: "submitted",
      delivery_status: "needs_link",
      last_error_code: "EINVOICE_NEEDS_LINK",
      may_have_landed: "true",
      provider_message_id: null,
      einvoice_provider_message_id: null,
      next_retry_at: null,
    });
    expect(s.posts()).toBe(2);
  });

  it("a timeout then a 409 that names the document links it and polling resumes", async () => {
    const args = await readyInvoice();
    const s = scripted((c, n) => {
      if (c.method === "GET") return json(200, { id: "asp-77", status: "accepted" });
      return n === 1 ? timeout() : json(409, { message: "duplicate", id: "asp-77" });
    });
    const now = await queue(args, s.provider);
    const first = await runOnce(args, s.provider, now);
    const second = await runOnce(args, s.provider, new Date(first.next_retry_at));
    expect(second).toMatchObject({
      status: "submitted",
      einvoice_status: "submitted",
      provider_message_id: "asp-77",
      einvoice_provider_message_id: "asp-77",
      next_retry_at: null,
    });
    expect(second.delivery_status).not.toBe("needs_link");
    // The flag only guards "no id yet": it is cleared once the id is stored.
    expect(second.may_have_landed).toBe("false");
    // The 409 body id was confirmed by one read-only lookup before it was adopted.
    expect(s.calls.filter((c) => c.method === "GET")).toHaveLength(1);

    const { refreshAndPersist } = await import("../../server/services/einvoice/workflow");
    const polled = await refreshAndPersist({
      invoice: await reloaded(args),
      company: args.company,
      provider: s.provider,
    });
    expect(polled.ok).toBe(true);
    expect(await stored(args.invoice.id)).toMatchObject({
      einvoice_status: "accepted",
      provider_message_id: "asp-77",
    });
  });

  it("a 409 id the provider cannot confirm holds the document for linking instead", async () => {
    const args = await readyInvoice();
    const s = scripted((c, n) => {
      if (c.method === "GET") return json(404, { message: "unknown" });
      return n === 1 ? timeout() : json(409, { message: "duplicate", id: "asp-typo" });
    });
    const now = await queue(args, s.provider);
    const first = await runOnce(args, s.provider, now);
    const second = await runOnce(args, s.provider, new Date(first.next_retry_at));
    expect(second).toMatchObject({
      delivery_status: "needs_link",
      may_have_landed: "true",
      provider_message_id: null,
      einvoice_provider_message_id: null,
    });
    expect(s.calls.filter((c) => c.method === "GET")).toHaveLength(1);
  });

  it("a 409 on a fresh send stays a plain rejection (and reports no id)", async () => {
    const args = await readyInvoice();
    const s = scripted(() => json(409, { message: "duplicate", id: "asp-99" }));
    const now = await queue(args, s.provider);
    const row = await runOnce(args, s.provider, now);
    expect(row).toMatchObject({
      status: "rejected",
      einvoice_status: "rejected",
      delivery_status: "rejected",
      last_error_code: "PROVIDER_CONFLICT",
      provider_message_id: null,
      einvoice_provider_message_id: null,
      next_retry_at: null,
    });
    expect(row.may_have_landed).not.toBe("true");
  });

  it("5xx until the retries are spent ends needs_link with the sticky flag and no resend", async () => {
    const args = await readyInvoice();
    const { EINVOICE_MAX_ATTEMPTS } = await import("../../server/services/einvoice-status");
    const s = scripted(() => json(503, { message: "down" }));
    const now = await queue(args, s.provider);
    const row = await drive(args, s.provider, now);
    expect(row).toMatchObject({
      status: "submitted",
      delivery_status: "needs_link",
      last_error_code: "EINVOICE_NEEDS_LINK",
      may_have_landed: "true",
      provider_message_id: null,
      attempts: EINVOICE_MAX_ATTEMPTS,
    });
    expect(s.posts()).toBe(EINVOICE_MAX_ATTEMPTS);

    const { enqueueEInvoiceSubmission } = await import("../../server/services/einvoice/workflow");
    const resend = await enqueueEInvoiceSubmission({
      invoice: await reloaded(args),
      company: args.company,
      actorId: args.actorId,
      provider: s.provider,
      regenerate: true,
    });
    expect(resend).toMatchObject({ ok: false, status: 409, code: "EINVOICE_ALREADY_SUBMITTED" });
  });

  it("a later 401 after an ambiguous attempt still ends needs_link, never resendable", async () => {
    const args = await readyInvoice();
    const s = scripted((_c, n) => (n === 1 ? json(503) : json(401, { message: "bad key" })));
    const now = await queue(args, s.provider);
    const first = await runOnce(args, s.provider, now);
    expect(first.may_have_landed).toBe("true");
    const second = await runOnce(args, s.provider, new Date(first.next_retry_at));
    // The 401 says nothing about the first request: it is retried, and the flag survives.
    expect(second).toMatchObject({ delivery_status: "delivery_failed", may_have_landed: "true" });
    const row = await drive(args, s.provider, new Date(second.next_retry_at));
    expect(row).toMatchObject({
      delivery_status: "needs_link",
      may_have_landed: "true",
      provider_message_id: null,
    });
  });

  it("the sticky flag blocks a resend even when the last error code looks harmless", async () => {
    const args = await readyInvoice();
    const s = scripted(() => json(503));
    const now = await queue(args, s.provider);
    await runOnce(args, s.provider, now);
    // The end state the old code-based check mistook for a refusal: failed with a 401 code, no retry.
    await h.sql(
      `UPDATE einvoice_documents SET status = 'failed', delivery_status = 'delivery_failed',
         last_error_code = 'PROVIDER_AUTH', next_retry_at = NULL WHERE invoice_id = $1`,
      [args.invoice.id]
    );
    const { enqueueEInvoiceSubmission } = await import("../../server/services/einvoice/workflow");
    const blocked = await enqueueEInvoiceSubmission({
      invoice: await reloaded(args),
      company: args.company,
      actorId: args.actorId,
      provider: s.provider,
      regenerate: true,
    });
    expect(blocked).toMatchObject({ ok: false, status: 409, code: "EINVOICE_ALREADY_SUBMITTED" });

    await h.sql(
      `UPDATE einvoice_documents
         SET validation = jsonb_set(validation, '{submission,mayHaveLanded}', 'false')
       WHERE invoice_id = $1`,
      [args.invoice.id]
    );
    const allowed = await enqueueEInvoiceSubmission({
      invoice: await reloaded(args),
      company: args.company,
      actorId: args.actorId,
      provider: s.provider,
      regenerate: true,
    });
    expect(allowed.ok, JSON.stringify(allowed)).toBe(true);
  });

  it("429 is retried, never ambiguous, and the invoice stays resendable", async () => {
    const args = await readyInvoice();
    const s = scripted(() => json(429, { message: "slow down" }));
    const now = await queue(args, s.provider);
    const first = await runOnce(args, s.provider, now);
    expect(first).toMatchObject({
      status: "failed",
      delivery_status: "delivery_failed",
      last_error_code: "PROVIDER_THROTTLED",
    });
    expect(first.next_retry_at).toBeTruthy();
    expect(first.may_have_landed).not.toBe("true");

    const row = await drive(args, s.provider, new Date(first.next_retry_at));
    expect(row).toMatchObject({
      status: "failed",
      delivery_status: "delivery_failed",
      last_error_code: "PROVIDER_THROTTLED",
      provider_message_id: null,
    });
    expect(row.may_have_landed).not.toBe("true");

    const { enqueueEInvoiceSubmission } = await import("../../server/services/einvoice/workflow");
    const resend = await enqueueEInvoiceSubmission({
      invoice: await reloaded(args),
      company: args.company,
      actorId: args.actorId,
      provider: s.provider,
      regenerate: true,
    });
    expect(resend.ok, JSON.stringify(resend)).toBe(true);
  });
});

describe("T-746 operator exits from needs_link", () => {
  async function member(owner: Tenant, role: string): Promise<Tenant> {
    const m = await h.createSecondTenant({ name: `T746${role}` });
    await h.sql("INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)", [
      owner.company.id,
      m.user.id,
      role,
    ]);
    return m;
  }

  it("link: a verified id ends submitted with an audit row", async () => {
    const args = await readyInvoice();
    await heldForLinking(args);
    const lookup = scripted(() => json(200, { id: "asp-5", status: "accepted" }));
    state.provider = lookup.provider;
    const r = await args.tenant.as.post(`/api/invoices/${args.invoice.id}/einvoice/link`, {
      providerMessageId: "  asp-5 ",
    });
    expect(r.status, r.text).toBe(200);
    // Only the status lookup went out: a GET for that id, no POST.
    expect(lookup.calls).toEqual([
      { method: "GET", url: "https://asp.example.ae/v1/invoices/asp-5" },
    ]);
    expect(await stored(args.invoice.id)).toMatchObject({
      einvoice_status: "accepted",
      provider_message_id: "asp-5",
      einvoice_provider_message_id: "asp-5",
      next_retry_at: null,
    });
    const audit = await h.sql(
      "SELECT user_id FROM audit_logs WHERE resource_id = $1 AND action = 'invoice.einvoice_linked'",
      [args.invoice.id]
    );
    expect(audit).toEqual([{ user_id: args.actorId }]);
  });

  it("link: an id the provider does not confirm returns 422 and changes nothing", async () => {
    const args = await readyInvoice();
    const before = await heldForLinking(args);
    for (const status of [404, 401, 429, 503]) {
      state.provider = scripted(() => json(status, { message: "no" })).provider;
      const r = await args.tenant.as.post(`/api/invoices/${args.invoice.id}/einvoice/link`, {
        providerMessageId: "asp-404",
      });
      expect(r.status, `${status}: ${r.text}`).toBe(422);
      expect(r.body.code).toBe("EINVOICE_LINK_NOT_VERIFIED");
    }
    expect(await stored(args.invoice.id)).toEqual(before);
  });

  it("link: a 200 that does not itself name the id with a recognised status is not proof", async () => {
    const args = await readyInvoice();
    const before = await heldForLinking(args);
    const answers: Array<[string, unknown]> = [
      ["empty body", {}],
      ["unknown status", { id: "asp-typo", status: "gibberish" }],
      ["different id", { id: "asp-other", status: "accepted" }],
      ["failed status", { id: "asp-typo", status: "failed" }],
      ["no status", { id: "asp-typo" }],
    ];
    for (const [name, body] of answers) {
      state.provider = scripted(() => json(200, body)).provider;
      const r = await args.tenant.as.post(`/api/invoices/${args.invoice.id}/einvoice/link`, {
        providerMessageId: "asp-typo",
      });
      expect(r.status, `${name}: ${r.text}`).toBe(422);
      expect(r.body.code, name).toBe("EINVOICE_LINK_NOT_VERIFIED");
    }
    expect(await stored(args.invoice.id)).toEqual(before);
  });

  it("link and release refuse a document of another provider (409) and change nothing", async () => {
    const args = await readyInvoice();
    const before = await heldForLinking(args);
    await h.sql("UPDATE einvoice_documents SET provider = 'acube' WHERE invoice_id = $1", [
      args.invoice.id,
    ]);
    const quiet = scripted(() => {
      throw new Error("must not call the provider");
    });
    state.provider = quiet.provider;
    const link = await args.tenant.as.post(`/api/invoices/${args.invoice.id}/einvoice/link`, {
      providerMessageId: "asp-5",
    });
    expect(link.status, link.text).toBe(409);
    expect(link.body.code).toBe("EINVOICE_RECOVERY_NOT_SUPPORTED");
    const release = await args.tenant.as.post(`/api/invoices/${args.invoice.id}/einvoice/release`, {
      confirmNotHeld: true,
    });
    expect(release.status, release.text).toBe(409);
    expect(release.body.code).toBe("EINVOICE_RECOVERY_NOT_SUPPORTED");
    expect(quiet.calls).toEqual([]);
    expect(await stored(args.invoice.id)).toEqual(before);
  });

  it("link: another tenant gets 404, a role without tax.submit gets 403, a bad body 400", async () => {
    const args = await readyInvoice();
    await heldForLinking(args);
    const lookup = scripted(() => json(200, { id: "asp-5", status: "accepted" }));
    state.provider = lookup.provider;
    const path = `/api/invoices/${args.invoice.id}/einvoice/link`;

    const stranger = await h.createSecondTenant({ name: "T746stranger", emailVerified: true });
    const foreign = await stranger.as.post(path, { providerMessageId: "asp-5" });
    expect(foreign.status, foreign.text).toBe(404);

    const employee = await member(args.tenant, "employee");
    const denied = await employee.as.post(path, { providerMessageId: "asp-5" });
    expect(denied.status, denied.text).toBe(403);

    const bad = await args.tenant.as.post(path, { providerMessageId: "" });
    expect(bad.status, bad.text).toBe(400);

    expect(lookup.calls).toEqual([]);
    expect(await stored(args.invoice.id)).toMatchObject({
      delivery_status: "needs_link",
      provider_message_id: null,
    });
  });

  it("link and release refuse a document that is not waiting for a link (409)", async () => {
    const args = await readyInvoice();
    const s = scripted(() => json(200, { id: "asp-6", status: "submitted" }));
    state.provider = s.provider;
    const now = await queue(args, s.provider);
    await runOnce(args, s.provider, now);
    const link = await args.tenant.as.post(`/api/invoices/${args.invoice.id}/einvoice/link`, {
      providerMessageId: "asp-7",
    });
    expect(link.status, link.text).toBe(409);
    expect(link.body.code).toBe("EINVOICE_NOT_NEEDS_LINK");
    const release = await args.tenant.as.post(`/api/invoices/${args.invoice.id}/einvoice/release`, {
      confirmNotHeld: true,
    });
    expect(release.status, release.text).toBe(409);
    expect(release.body.code).toBe("EINVOICE_NOT_NEEDS_LINK");
    expect(await stored(args.invoice.id)).toMatchObject({ provider_message_id: "asp-6" });
  });

  it("release: needs_link becomes delivery_failed, nothing is sent, and a resubmit dispatches", async () => {
    const args = await readyInvoice();
    await heldForLinking(args);
    const quiet = scripted(() => {
      throw new Error("release must not call the provider");
    });
    state.provider = quiet.provider;
    const path = `/api/invoices/${args.invoice.id}/einvoice/release`;

    // The literal confirmation is required, and a role without tax.submit is refused.
    const unconfirmed = await args.tenant.as.post(path, { confirmNotHeld: false });
    expect(unconfirmed.status, unconfirmed.text).toBe(400);
    const employee = await member(args.tenant, "employee");
    expect((await employee.as.post(path, { confirmNotHeld: true })).status).toBe(403);
    expect((await stored(args.invoice.id)).delivery_status).toBe("needs_link");

    const r = await args.tenant.as.post(path, { confirmNotHeld: true });
    expect(r.status, r.text).toBe(200);
    expect(quiet.calls).toEqual([]);
    expect(await stored(args.invoice.id)).toMatchObject({
      status: "failed",
      einvoice_status: "failed",
      delivery_status: "delivery_failed",
      last_error_code: "EINVOICE_RELEASED_FOR_RESEND",
      may_have_landed: "false",
      provider_message_id: null,
      einvoice_provider_message_id: null,
      next_retry_at: null,
    });
    const audit = await h.sql(
      "SELECT user_id, details FROM audit_logs WHERE resource_id = $1 AND action = 'invoice.einvoice_released_for_resend'",
      [args.invoice.id]
    );
    expect(audit).toHaveLength(1);
    expect(audit[0].user_id).toBe(args.actorId);
    const details = JSON.parse(audit[0].details as string);
    expect(details.before).toMatchObject({ delivery: "needs_link", mayHaveLanded: true });
    expect(details.after).toMatchObject({
      delivery: "delivery_failed",
      errorCode: "EINVOICE_RELEASED_FOR_RESEND",
      mayHaveLanded: false,
    });

    // A second release has nothing to release.
    const again = await args.tenant.as.post(path, { confirmNotHeld: true });
    expect(again.status, again.text).toBe(409);

    // The ordinary resubmit route accepts it and the worker dispatches it.
    await h.sql("UPDATE companies SET einvoice_partner = 'http' WHERE id = $1", [args.company.id]);
    const sent = scripted(() => json(200, { id: "asp-8", status: "submitted" }));
    state.provider = sent.provider;
    const resubmit = await args.tenant.as.post(
      `/api/invoices/${args.invoice.id}/einvoice/resubmit`,
      {}
    );
    expect(resubmit.status, resubmit.text).toBe(202);
    const due = await stored(args.invoice.id);
    expect(due).toMatchObject({ status: "generated" });
    await h.sql("UPDATE einvoice_documents SET next_retry_at = NULL WHERE invoice_id <> $1", [
      args.invoice.id,
    ]);
    const dispatched = await runOnce(args, sent.provider, new Date(Date.now() + 1000));
    expect(dispatched).toMatchObject({
      einvoice_status: "submitted",
      provider_message_id: "asp-8",
    });
    expect(sent.posts()).toBe(1);
  });
});

describe("T-709 a poll the provider keeps answering 404/410", () => {
  async function submittedAt(args: Ready, id: string, hoursAgo: number) {
    const s = scripted((c) =>
      c.method === "POST" ? json(200, { id, status: "submitted" }) : json(404, { message: "gone" })
    );
    const now = await queue(args, s.provider);
    const row = await runOnce(args, s.provider, now);
    expect(row).toMatchObject({ einvoice_status: "submitted", provider_message_id: id });
    await h.sql(
      `UPDATE invoices SET einvoice_submitted_at = (now() AT TIME ZONE 'UTC') - make_interval(hours => $2)
        WHERE id = $1`,
      [args.invoice.id, hoursAgo]
    );
    await h.sql(
      `UPDATE einvoice_documents SET submitted_at = (now() AT TIME ZONE 'UTC') - make_interval(hours => $2)
        WHERE invoice_id = $1`,
      [args.invoice.id, hoursAgo]
    );
    return s;
  }

  async function poll(args: Ready, provider: HttpEInvoiceProvider) {
    const { refreshAndPersist } = await import("../../server/services/einvoice/workflow");
    const result = await refreshAndPersist({
      invoice: await reloaded(args),
      company: args.company,
      provider,
    });
    expect(result.ok).toBe(false);
    return stored(args.invoice.id);
  }

  it("three 404 polls after 24h hold the document as DOC_MISSING and keep its id", async () => {
    const args = await readyInvoice();
    const s = await submittedAt(args, "asp-9", 25);
    expect(await poll(args, s.provider)).toMatchObject({
      delivery_status: expect.not.stringMatching(/^needs_link$/),
      not_found_polls: "1",
    });
    expect(await poll(args, s.provider)).toMatchObject({ not_found_polls: "2" });
    const lost = await poll(args, s.provider);
    expect(lost).toMatchObject({
      status: "submitted",
      einvoice_status: "submitted",
      delivery_status: "needs_link",
      last_error_code: "EINVOICE_PROVIDER_DOC_MISSING",
      may_have_landed: "true",
      previous_id: "asp-9",
      // Never silently cleared: only an operator link or release replaces the recorded id.
      provider_message_id: "asp-9",
      einvoice_provider_message_id: "asp-9",
    });

    // The operator links the id the provider really holds: it replaces the lost one.
    const fixed = scripted(() => json(200, { id: "asp-10", status: "accepted" }));
    state.provider = fixed.provider;
    const linked = await args.tenant.as.post(`/api/invoices/${args.invoice.id}/einvoice/link`, {
      providerMessageId: "asp-10",
    });
    expect(linked.status, linked.text).toBe(200);
    expect(await stored(args.invoice.id)).toMatchObject({
      einvoice_status: "accepted",
      provider_message_id: "asp-10",
      einvoice_provider_message_id: "asp-10",
    });
  });

  it("releasing a DOC_MISSING hold clears the stale id and records it as previous", async () => {
    const args = await readyInvoice();
    const s = await submittedAt(args, "asp-11", 30);
    for (let i = 0; i < 3; i++) await poll(args, s.provider);
    expect((await stored(args.invoice.id)).last_error_code).toBe("EINVOICE_PROVIDER_DOC_MISSING");
    const r = await args.tenant.as.post(`/api/invoices/${args.invoice.id}/einvoice/release`, {
      confirmNotHeld: true,
    });
    expect(r.status, r.text).toBe(200);
    expect(await stored(args.invoice.id)).toMatchObject({
      status: "failed",
      delivery_status: "delivery_failed",
      last_error_code: "EINVOICE_RELEASED_FOR_RESEND",
      provider_message_id: null,
      einvoice_provider_message_id: null,
      previous_id: "asp-11",
      may_have_landed: "false",
      not_found_polls: "0",
    });
  });

  it("404 polls within 24h of submission only count: the document stays submitted", async () => {
    const args = await readyInvoice();
    const s = await submittedAt(args, "asp-12", 1);
    for (let i = 0; i < 4; i++) await poll(args, s.provider);
    const row = await stored(args.invoice.id);
    expect(row).toMatchObject({ einvoice_status: "submitted", provider_message_id: "asp-12" });
    expect(row.delivery_status).not.toBe("needs_link");
    expect(row.last_error_code).not.toBe("EINVOICE_PROVIDER_DOC_MISSING");
    expect(row.not_found_polls).toBe("4");
  });

  it("a successful poll resets the consecutive count", async () => {
    const args = await readyInvoice();
    let alive = false;
    const s = scripted((c) =>
      c.method === "POST"
        ? json(200, { id: "asp-13", status: "submitted" })
        : alive
          ? json(200, { id: "asp-13", status: "submitted" })
          : json(410, { message: "gone" })
    );
    const now = await queue(args, s.provider);
    await runOnce(args, s.provider, now);
    await h.sql(
      `UPDATE invoices SET einvoice_submitted_at = (now() AT TIME ZONE 'UTC') - interval '48 hours'
        WHERE id = $1`,
      [args.invoice.id]
    );
    await poll(args, s.provider);
    expect((await poll(args, s.provider)).not_found_polls).toBe("2");
    alive = true;
    const { refreshAndPersist } = await import("../../server/services/einvoice/workflow");
    const ok = await refreshAndPersist({
      invoice: await reloaded(args),
      company: args.company,
      provider: s.provider,
    });
    expect(ok.ok, JSON.stringify(ok)).toBe(true);
    expect((await stored(args.invoice.id)).not_found_polls).toBe("0");
    alive = false;
    // Two more misses after the reset are not three in a row: still not held.
    await poll(args, s.provider);
    const row = await poll(args, s.provider);
    expect(row.delivery_status).not.toBe("needs_link");
    expect(row.not_found_polls).toBe("2");
  });
});
