/**
 * T-267: bulk payment chasing queues reminder emails through the outbox. A row counts as queued
 * (and advances the chase level) only when the outbox accepted it; a customer with no email, or
 * another company's invoice, records nothing.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

vi.mock("resend", () => ({
  Resend: class {
    emails = { send: vi.fn() };
  },
}));

const h = useHarness();

/** Configure a provider; mail is queued (deliverNow false), never delivered in these tests. */
function withProvider() {
  process.env.RESEND_API_KEY = "re_test_t267";
}
afterEach(() => {
  delete process.env.RESEND_API_KEY;
});
const DATE = dubaiToday();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function overdueInvoice(t: Tenant, email: string | null) {
  const c = await t.as.post(`${base(t)}/customer-contacts`, {
    name: "Gulf Retail LLC",
    ...(email ? { email } : {}),
    emirate: "dubai",
  });
  expect(c.status, c.text).toBeLessThan(300);
  const r = await t.as.post(`${base(t)}/invoices`, {
    contactId: c.body.id,
    date: DATE,
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 0.05 }],
  });
  expect(r.status, r.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${r.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  await h.sql(
    `UPDATE invoices SET date = now() - interval '30 days', due_date = now() - interval '5 days'
     WHERE id = $1`,
    [r.body.id]
  );
  return r.body.id as string;
}

const level = async (id: string) =>
  Number((await h.sql(`SELECT chase_level FROM invoices WHERE id = $1`, [id]))[0].chase_level);
const outbox = (companyId: string) =>
  h.sql(`SELECT 1 FROM email_outbox WHERE category = 'reminder' AND company_id = $1`, [companyId]);

describe("T-267 bulk chase outbox", () => {
  it("no provider configured: every row is skipped, nothing queued or recorded", async () => {
    const t = await h.createTenant();
    const id = await overdueInvoice(t, "ap@gulfretail.example");
    const r = await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({
      queued: 0,
      skipped: 1,
      results: [{ invoiceId: id, status: "skipped_no_provider" }],
    });
    expect(await outbox(t.company.id)).toHaveLength(0);
    expect(await level(id)).toBe(0);
    expect((await t.as.get(`/api/chasing/history/${t.company.id}`)).body).toHaveLength(0);
  });

  it("an outbox row in a dead state is skipped and the level is unchanged", async () => {
    withProvider();
    const t = await h.createTenant();
    const id = await overdueInvoice(t, "ap@gulfretail.example");
    await h.sql(
      `INSERT INTO email_outbox (company_id, to_address, subject, category, status, idempotency_key)
       VALUES ($1, 'ap@gulfretail.example', 's', 'reminder', 'dead', $2)`,
      [t.company.id, `chase:${id}:1:0`]
    );
    const r = await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({
      queued: 0,
      skipped: 1,
      results: [{ invoiceId: id, status: "skipped_outbox_refused" }],
    });
    expect(await level(id)).toBe(0);
    expect((await t.as.get(`/api/chasing/history/${t.company.id}`)).body).toHaveLength(0);
  });

  it("a contact with no email: nothing queued, level unchanged, no outbox row", async () => {
    withProvider();
    const t = await h.createTenant();
    const id = await overdueInvoice(t, null);
    const before = await level(id);
    const r = await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({
      queued: 0,
      skipped: 1,
      results: [{ invoiceId: id, status: "skipped_no_email" }],
    });
    expect(r.body.sent).toBeUndefined();
    expect(await level(id)).toBe(before);
    expect(await outbox(t.company.id)).toHaveLength(0);
    const history = await t.as.get(`/api/chasing/history/${t.company.id}`);
    expect(history.body).toHaveLength(0);
  });

  it("a contact with an email: one outbox row, level +1, reported as queued", async () => {
    withProvider();
    const t = await h.createTenant();
    const id = await overdueInvoice(t, "ap@gulfretail.example");
    const before = await level(id);
    const r = await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({
      queued: 1,
      skipped: 0,
      results: [{ invoiceId: id, status: "queued" }],
    });
    expect(await outbox(t.company.id)).toHaveLength(1);
    expect(await level(id)).toBe(before + 1);
    // A second run in the same minute neither re-queues nor advances the level.
    const again = await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
    expect(again.body.queued).toBe(0);
    expect(await outbox(t.company.id)).toHaveLength(1);
    expect(await level(id)).toBe(before + 1);
  });

  it("another company's invoice id is ignored", async () => {
    withProvider();
    const a = await h.createTenant();
    const b = await h.createTenant();
    const foreign = await overdueInvoice(b, "ap@other.example");
    const r = await a.as.post(`/api/chasing/bulk-send/${a.company.id}`, {
      language: "en",
      invoiceIds: [foreign],
    });
    expect(r.status, r.text).toBe(200);
    expect(r.body.queued).toBe(0);
    expect(await level(foreign)).toBe(0);
    expect(await outbox(b.company.id)).toHaveLength(0);
    const single = await a.as.post(`/api/chasing/send/${foreign}`, { method: "manual" });
    expect(single.status).toBe(404);
    const crossCompany = await a.as.post(`/api/chasing/bulk-send/${b.company.id}`, {});
    expect(crossCompany.status).toBe(404);
  });

  it("the single send records a manual chase, never an email", async () => {
    const t = await h.createTenant();
    const id = await overdueInvoice(t, "ap@gulfretail.example");
    const r = await t.as.post(`/api/chasing/send/${id}`, { method: "email", language: "en" });
    expect(r.status, r.text).toBe(200);
    expect(r.body.chase.method).toBe("manual");
    expect(await outbox(t.company.id)).toHaveLength(0);
  });

  it("T-277: a claim with a stale lastChasedAt does not send; concurrent runs chase once", async () => {
    withProvider();
    const t = await h.createTenant();
    const id = await overdueInvoice(t, "ap@gulfretail.example");
    const [a, b] = await Promise.all([
      t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" }),
      t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" }),
    ]);
    expect(a.status, a.text).toBe(200);
    expect(b.status, b.text).toBe(200);
    expect(a.body.queued + b.body.queued).toBe(1);
    expect(await outbox(t.company.id)).toHaveLength(1);
    expect(await level(id)).toBe(1);

    // Direct compare-and-set: the value a stale run read (null) no longer matches.
    const { storage } = await import("../../server/storage");
    const stale = await storage.tryClaimChaseSlot(id, 2, new Date(Date.now() + 3_600_000), 0, null);
    expect(stale).toBe(false);
    expect(await level(id)).toBe(1);
    const [row] = await h.sql(`SELECT last_chased_at FROM invoices WHERE id = $1`, [id]);
    const fresh = await storage.tryClaimChaseSlot(
      id,
      2,
      new Date(Date.now() + 3_600_000),
      0,
      new Date(row.last_chased_at)
    );
    expect(fresh).toBe(true);
  });

  it("T-277: history reports the outbox row's real status", async () => {
    withProvider();
    const t = await h.createTenant();
    const id = await overdueInvoice(t, "ap@gulfretail.example");
    const r = await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
    expect(r.body.queued).toBe(1);
    const hist = async () =>
      (await t.as.get(`/api/chasing/history/${t.company.id}`)).body as { status: string }[];
    expect((await hist())[0].status).toBe("queued");
    await h.sql(`UPDATE email_outbox SET status = 'dead' WHERE related_entity_id = $1`, [id]);
    expect((await hist())[0].status).toBe("failed");
    await h.sql(`UPDATE email_outbox SET status = 'sent' WHERE related_entity_id = $1`, [id]);
    expect((await hist())[0].status).toBe("sent");
  });
});
