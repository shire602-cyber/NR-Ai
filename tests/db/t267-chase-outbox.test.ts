/**
 * T-267: bulk payment chasing queues reminder emails through the outbox. A row counts as queued
 * (and advances the chase level) only when the outbox accepted it; a customer with no email, or
 * another company's invoice, records nothing.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";
import en from "../../client/src/locales/en/invoices.json";
import ar from "../../client/src/locales/ar/invoices.json";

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

/** last_chased_at as a UTC Date (the column has no time zone, so read it as text and add Z). */
const lastChasedAt = async (id: string) => {
  const [r] = await h.sql(`SELECT last_chased_at::text AS v FROM invoices WHERE id = $1`, [id]);
  return new Date(`${String(r.v).replace(" ", "T")}Z`);
};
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
    const current = await lastChasedAt(id);
    const fresh = await storage.tryClaimChaseSlot(
      id,
      2,
      new Date(Date.now() + 3_600_000),
      0,
      current
    );
    expect(fresh).toBe(true);
  });

  it("T-277: a route call with a stale read loses the CAS past the lockout and still records the mail", async () => {
    withProvider();
    const t = await h.createTenant();
    const id = await overdueInvoice(t, "ap@gulfretail.example");
    // A prior chase 10 days ago (chaseable again, far outside the 30s lockout), so only the compare-and-set can reject the claim.
    await h.sql(
      `UPDATE invoices SET chase_level = 1,
         last_chased_at = date_trunc('milliseconds', now() AT TIME ZONE 'UTC' - interval '10 days')
       WHERE id = $1`,
      [id]
    );
    const seeded = await lastChasedAt(id);
    const { storage } = await import("../../server/storage");
    const real = storage.tryClaimChaseSlot.bind(storage);
    const spy = vi
      .spyOn(storage, "tryClaimChaseSlot")
      .mockImplementation(async (invoiceId, lvl, now, lockout, expected) => {
        // A concurrent run claims the invoice between this run's read and its claim.
        await h.sql(
          `UPDATE invoices SET last_chased_at = date_trunc('milliseconds', now() AT TIME ZONE 'UTC' - interval '2 minutes')
           WHERE id = $1`,
          [invoiceId]
        );
        return real(invoiceId, lvl, now, lockout, expected);
      });
    try {
      const r = await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
      expect(r.status, r.text).toBe(200);
      expect(r.body.queued).toBe(0);
      expect(r.body.results[0]).toMatchObject({ invoiceId: id, status: "skipped_recent_chase" });
      // The route passed the value it read, not null and not a fresh date.
      expect(spy).toHaveBeenCalledTimes(1);
      const passed = spy.mock.calls[0][4] as Date;
      expect(passed.getTime()).toBe(seeded.getTime());
    } finally {
      spy.mockRestore();
    }
    // The mail was queued before the claim, so it has a history row (level untouched).
    expect(await level(id)).toBe(1);
    expect(await outbox(t.company.id)).toHaveLength(1);
    const hist = (await t.as.get(`/api/chasing/history/${t.company.id}`)).body as {
      status: string;
      meta: string | null;
    }[];
    expect(hist).toHaveLength(1);
    const [ob] = await h.sql(`SELECT id FROM email_outbox WHERE company_id = $1`, [t.company.id]);
    expect(JSON.parse(hist[0].meta ?? "{}").outboxId).toBe(ob.id);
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
    const emailed = (await hist())[0].status;
    // An emailed chase is not the manual "sent" ("Prepared") status, and has its own label.
    expect(emailed).toBe("emailed");
    expect((en as Record<string, string>)[`invoices.reminders.status.${emailed}`]).toBe("Emailed");
    expect((ar as Record<string, string>)[`invoices.reminders.status.${emailed}`]).toBe(
      "أُرسل بالبريد"
    );
    await h.sql(`UPDATE email_outbox SET status = 'delivered' WHERE related_entity_id = $1`, [id]);
    expect((await hist())[0].status).toBe("emailed");
    await h.sql(
      `UPDATE email_outbox SET status = 'blocked_no_provider' WHERE related_entity_id = $1`,
      [id]
    );
    const blocked = (await hist())[0].status;
    expect(blocked).toBe("blocked_no_provider");
    expect((en as Record<string, string>)[`invoices.reminders.status.${blocked}`]).toBeTruthy();
    expect((ar as Record<string, string>)[`invoices.reminders.status.${blocked}`]).toBeTruthy();
  });

  /** Queue the chase mail ahead of the route (as a run that crashed before its claim would). */
  async function preSeedOutbox(t: Tenant, invoiceId: string) {
    const { sendEmail } = await import("../../server/services/email.service");
    const mail = await sendEmail("ap@gulfretail.example", "seed", "seed", {
      companyId: t.company.id,
      category: "reminder",
      relatedEntityType: "invoice",
      relatedEntityId: invoiceId,
      deliverNow: false,
      idempotencyKey: `chase:${invoiceId}:1:0`,
    });
    expect(mail.queued, JSON.stringify(mail)).toBe(true);
    return mail.id as string;
  }
  const historyRows = async (t: Tenant) =>
    (await t.as.get(`/api/chasing/history/${t.company.id}`)).body as { meta: string | null }[];

  it("T-282: a stale-CAS run on a pre-existing outbox row still records exactly one history row", async () => {
    withProvider();
    const t = await h.createTenant();
    const id = await overdueInvoice(t, "ap@gulfretail.example");
    const outboxId = await preSeedOutbox(t, id);
    const { storage } = await import("../../server/storage");
    const spy = vi.spyOn(storage, "tryClaimChaseSlot").mockResolvedValue(false);
    try {
      // The key already exists (duplicate=true) and the claim is lost: no row yet, so record one.
      const r = await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
      expect(r.status, r.text).toBe(200);
      expect(r.body.results[0]).toMatchObject({ invoiceId: id, status: "skipped_recent_chase" });
      let rows = await historyRows(t);
      expect(rows).toHaveLength(1);
      expect(JSON.parse(rows[0].meta ?? "{}").outboxId).toBe(outboxId);
      // A second losing run for the same outbox id adds nothing.
      await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
      rows = await historyRows(t);
      expect(rows).toHaveLength(1);
    } finally {
      spy.mockRestore();
    }
    expect(await outbox(t.company.id)).toHaveLength(1);
  });

  it("T-282: a chase row already carrying the outbox id is not duplicated, winner or loser", async () => {
    withProvider();
    const t = await h.createTenant();
    const id = await overdueInvoice(t, "ap@gulfretail.example");
    const outboxId = await preSeedOutbox(t, id);
    const { storage } = await import("../../server/storage");
    await storage.createPaymentChase({
      companyId: t.company.id,
      invoiceId: id,
      level: 1,
      method: "email",
      language: "en",
      messageText: "seed",
      daysOverdueAtSend: 5,
      amountAtSend: 1050,
      status: "queued",
      sentAt: new Date(),
      triggeredBy: null,
      meta: JSON.stringify({ outboxId }),
    } as never);
    expect(await storage.chaseExistsForOutbox(t.company.id, outboxId)).toBe(true);
    // Another company never sees it.
    const other = await h.createTenant();
    expect(await storage.chaseExistsForOutbox(other.company.id, outboxId)).toBe(false);
    // Winner path: the claim succeeds, but a row for this outbox id exists.
    const r = await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
    expect(r.status, r.text).toBe(200);
    expect(await historyRows(t)).toHaveLength(1);
    // Loser path.
    await h.sql(`UPDATE invoices SET chase_level = 0, last_chased_at = NULL WHERE id = $1`, [id]);
    const spy = vi.spyOn(storage, "tryClaimChaseSlot").mockResolvedValue(false);
    try {
      await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
    } finally {
      spy.mockRestore();
    }
    expect(await historyRows(t)).toHaveLength(1);
  });

  it("T-277: another company's outbox id in a chase's meta is never read", async () => {
    withProvider();
    const a = await h.createTenant();
    const b = await h.createTenant();
    const idA = await overdueInvoice(a, "ap@a.example");
    const idB = await overdueInvoice(b, "ap@b.example");
    expect(
      (await a.as.post(`/api/chasing/bulk-send/${a.company.id}`, { language: "en" })).body.queued
    ).toBe(1);
    expect(
      (await b.as.post(`/api/chasing/bulk-send/${b.company.id}`, { language: "en" })).body.queued
    ).toBe(1);
    const [obB] = await h.sql(`SELECT id FROM email_outbox WHERE related_entity_id = $1`, [idB]);
    await h.sql(`UPDATE email_outbox SET status = 'dead' WHERE id = $1`, [obB.id]);
    await h.sql(`UPDATE payment_chases SET meta = $2 WHERE invoice_id = $1`, [
      idA,
      JSON.stringify({ outboxId: obB.id }),
    ]);
    const { storage } = await import("../../server/storage");
    expect((await storage.getChaseOutboxStatuses(a.company.id, [obB.id])).size).toBe(0);
    expect((await storage.getChaseOutboxStatuses(b.company.id, [obB.id])).get(obB.id)).toBe("dead");
    const hist = (await a.as.get(`/api/chasing/history/${a.company.id}`)).body as {
      status: string;
    }[];
    // B's dead row must not turn A's chase into "failed"; it keeps its own recorded status.
    expect(hist[0].status).toBe("queued");
  });
});
