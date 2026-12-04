/**
 * T-268: firm comms send routes (server/routes/firm-comms.routes.ts).
 *  - a customer (non-firm) user is refused on bulk-remind, send-email and send-whatsapp;
 *  - bulk-remind twice emails and logs once per due date (skipped_recent on the second run);
 *  - an Arabic-locale client gets the Arabic subject, an English one the English subject;
 *  - send-whatsapp for an unknown company is a 404 for a platform admin, not an FK 500;
 *  - dry-run preview is unchanged (no email, no log row).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function nrClient(owner: Tenant, name: string, locale: "en" | "ar", email: string) {
  const r = await owner.as.post("/api/firm/clients", { name });
  expect(r.status, r.text).toBe(201);
  const id = r.body.id as string;
  await h.sql("UPDATE companies SET locale = $1, contact_email = $2 WHERE id = $3", [
    locale,
    email,
    id,
  ]);
  await h.sql(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
     VALUES ($1, '2026-01-01', '2026-03-31', now() + interval '3 days', 'draft', $2)`,
    [id, owner.user.id]
  );
  return id;
}

const outboxCount = async (to: string) =>
  Number(
    (
      await h.sql<{ n: string }>(
        "SELECT count(*)::text AS n FROM email_outbox WHERE to_address = $1",
        [to]
      )
    )[0].n
  );

const reminderRows = (companyId: string) =>
  h.sql<{ subject: string }>(
    `SELECT subject FROM client_communications WHERE company_id = $1 AND template_type = 'vat_reminder'`,
    [companyId]
  );

let cached: ReturnType<typeof build> | undefined;
async function build() {
  const owner = await h.createTenant({ name: "T268 owner", firmRole: "firm_owner" });
  const tag = randomUUID().slice(0, 8);
  const enEmail = `t268-en-${tag}@example.com`;
  const arEmail = `t268-ar-${tag}@example.com`;
  const en = await nrClient(owner, "T268 English LLC", "en", enEmail);
  const ar = await nrClient(owner, "T268 Arabic LLC", "ar", arEmail);
  return { owner, en, ar, enEmail, arEmail };
}
const setup = () => (cached ??= build());

describe("T-268 firm comms routes", () => {
  it("refuses a customer (non-firm) user on bulk-remind, send-email and send-whatsapp", async () => {
    const customer = await h.createTenant({ name: "T268 customer" });
    const company = customer.company.id;
    const bulk = await customer.as.post("/api/firm/comms/bulk-remind", { daysAhead: 7 });
    expect(bulk.status, bulk.text).toBe(403);
    const email = await customer.as.post("/api/firm/comms/send-email", {
      companyId: company,
      recipientEmail: "x@example.com",
      subject: "s",
      body: "b",
    });
    expect(email.status, email.text).toBe(403);
    const wa = await customer.as.post("/api/firm/comms/send-whatsapp", {
      companyId: company,
      recipientPhone: "+971500000000",
      body: "b",
    });
    expect(wa.status, wa.text).toBe(403);
    const logged = await h.sql("SELECT 1 FROM client_communications WHERE company_id = $1", [
      company,
    ]);
    expect(logged).toHaveLength(0);
  });

  it("dry-run previews the due clients and sends and logs nothing", async () => {
    const s = await setup();
    const r = await s.owner.as.post("/api/firm/comms/bulk-remind", { daysAhead: 7, dryRun: true });
    expect(r.status, r.text).toBe(200);
    expect(r.body.dryRun).toBe(true);
    const ids = (r.body.preview as { companyId: string }[]).map((p) => p.companyId);
    expect(ids).toEqual(expect.arrayContaining([s.en, s.ar]));
    expect(r.body.count).toBe(r.body.preview.length);
    expect(await outboxCount(s.enEmail)).toBe(0);
    expect(await reminderRows(s.en)).toHaveLength(0);
  });

  it("bulk-remind twice sends and logs once; the second run reports skipped_recent", async () => {
    const s = await setup();
    const first = await s.owner.as.post("/api/firm/comms/bulk-remind", { daysAhead: 7 });
    expect(first.status, first.text).toBe(200);
    const mine = (b: { results: { companyId: string; skipped?: string }[] }, id: string) =>
      b.results.find((x) => x.companyId === id);
    expect(mine(first.body, s.en)?.skipped).toBeUndefined();
    expect(await outboxCount(s.enEmail)).toBe(1);
    expect(await reminderRows(s.en)).toHaveLength(1);

    const second = await s.owner.as.post("/api/firm/comms/bulk-remind", { daysAhead: 7 });
    expect(second.status, second.text).toBe(200);
    expect(mine(second.body, s.en)?.skipped).toBe("skipped_recent");
    expect(second.body.skipped_recent).toBeGreaterThanOrEqual(2);
    expect(await outboxCount(s.enEmail)).toBe(1);
    expect(await reminderRows(s.en)).toHaveLength(1);
  });

  it("a failed reminder does not block a resend, a queued one (held by the outbox) does", async () => {
    const owner = await h.createTenant({ name: "T268 retry owner", firmRole: "firm_owner" });
    const email = `t268-retry-${randomUUID().slice(0, 8)}@example.com`;
    const id = await nrClient(owner, "T268 Retry LLC", "en", email);

    const first = await owner.as.post("/api/firm/comms/bulk-remind", { daysAhead: 7 });
    expect(first.status, first.text).toBe(200);
    expect(await outboxCount(email)).toBe(1);
    // No provider in tests: the outbox holds the mail, so the log row is queued, not failed.
    const [row] = await h.sql<{ status: string }>(
      "SELECT status FROM client_communications WHERE company_id = $1 AND template_type = 'vat_reminder'",
      [id]
    );
    expect(row.status).toBe("queued");

    const held = await owner.as.post("/api/firm/comms/bulk-remind", { daysAhead: 7 });
    expect(held.body.results.find((r: { companyId: string }) => r.companyId === id).skipped).toBe(
      "skipped_recent"
    );
    expect(await outboxCount(email)).toBe(1);

    await h.sql(
      "UPDATE client_communications SET status = 'failed' WHERE company_id = $1 AND template_type = 'vat_reminder'",
      [id]
    );
    const retry = await owner.as.post("/api/firm/comms/bulk-remind", { daysAhead: 7 });
    expect(retry.status, retry.text).toBe(200);
    expect(retry.body.results.find((r: { companyId: string }) => r.companyId === id).skipped).toBe(
      undefined
    );
    expect(await reminderRows(id)).toHaveLength(2);
  });

  it("an Arabic-locale client gets an Arabic subject, an English one the English subject", async () => {
    const s = await setup();
    // Runs after the first bulk send in this file; ensure it happened regardless of order.
    await s.owner.as.post("/api/firm/comms/bulk-remind", { daysAhead: 7 });
    const [ar] = await reminderRows(s.ar);
    const [en] = await reminderRows(s.en);
    expect(ar.subject).toMatch(/[؀-ۿ]/);
    expect(ar.subject).not.toContain("VAT Return Reminder");
    expect(en.subject).toContain("VAT Return Reminder");
  });

  it("send-whatsapp for an unknown company is 404 for a platform admin (not an FK 500)", async () => {
    const admin = await h.createTenant({ name: "T268 admin", isAdmin: true });
    const wa = await admin.as.post("/api/firm/comms/send-whatsapp", {
      companyId: randomUUID(),
      recipientPhone: "+971500000000",
      body: "hello",
    });
    expect(wa.status, wa.text).toBe(404);
    expect(wa.body.message).toBe("Company not found");
    const email = await admin.as.post("/api/firm/comms/send-email", {
      companyId: randomUUID(),
      recipientEmail: "x@example.com",
      subject: "s",
      body: "b",
    });
    expect(email.status, email.text).toBe(404);
  });
});

describe("T-371 firm send-email logs outbox-held mail as queued", () => {
  const tmpl = async (channel: string, isActive: boolean) =>
    (
      await h.sql<{ id: string }>(
        `INSERT INTO communication_templates (name, channel, template_type, subject_template, body_template, is_active)
         VALUES ('T371 tmpl', $1, 'custom', 'Hello {{companyName}}', 'Body for {{companyName}}', $2) RETURNING id`,
        [channel, isActive]
      )
    )[0].id;

  it("logs queued with an outbox row, and an identical resubmit creates no second row", async () => {
    const owner = await h.createTenant({ name: "T371 owner", firmRole: "firm_owner" });
    const email = `t371-${randomUUID().slice(0, 8)}@example.com`;
    const companyId = await nrClient(owner, "T371 Client LLC", "en", email);
    const payload = { companyId, recipientEmail: email, subject: "Docs please", body: "Hello" };

    const first = await owner.as.post("/api/firm/comms/send-email", payload);
    expect(first.status, first.text).toBe(200);
    expect(first.body.success).toBe(false);
    expect(first.body.deliveryStatus).toBe("queued");
    expect(first.body.communication.status).toBe("queued");
    expect(first.body.note).toMatch(/outbox/i);
    expect(await outboxCount(email)).toBe(1);

    const again = await owner.as.post("/api/firm/comms/send-email", payload);
    expect(again.status, again.text).toBe(200);
    expect(again.body.duplicate).toBe(true);
    expect(await outboxCount(email)).toBe(1);
    const logged = await h.sql(
      "SELECT 1 FROM client_communications WHERE company_id = $1 AND channel = 'email'",
      [companyId]
    );
    expect(logged).toHaveLength(1);
  });

  it("a resend in a later minute while the first mail is still held is a duplicate, and emits no sent notification", async () => {
    const owner = await h.createTenant({ name: "T371 held owner", firmRole: "firm_owner" });
    const email = `t371-h-${randomUUID().slice(0, 8)}@example.com`;
    const companyId = await nrClient(owner, "T371 Held LLC", "en", email);
    const payload = { companyId, recipientEmail: email, subject: "Held docs", body: "Hello" };

    const first = await owner.as.post("/api/firm/comms/send-email", payload);
    expect(first.status, first.text).toBe(200);
    expect(first.body.deliveryStatus).toBe("queued");
    await new Promise((r) => setTimeout(r, 200));
    const restore = freezeTime(Date.now() + 5 * 60_000);
    try {
      const later = await owner.as.post("/api/firm/comms/send-email", {
        ...payload,
        recipientEmail: email.toUpperCase(),
      });
      expect(later.status, later.text).toBe(200);
      expect(later.body.duplicate).toBe(true);
      expect(later.body.deliveryStatus).toBe("queued");
    } finally {
      restore();
    }
    expect(await outboxCount(email)).toBe(1);
    const logged = await h.sql(
      "SELECT 1 FROM client_communications WHERE company_id = $1 AND channel = 'email'",
      [companyId]
    );
    expect(logged).toHaveLength(1);
    const notes = await h.sql(
      "SELECT 1 FROM notifications WHERE user_id = $1 AND related_entity_type = 'communication'",
      [owner.user.id]
    );
    expect(notes).toHaveLength(0);
  });

  it("refuses a company outside the firm's client list with 404 and sends nothing", async () => {
    const owner = await h.createTenant({ name: "T371 mine", firmRole: "firm_owner" });
    // Firm owners share the one NR firm, so the foreign company is an ordinary customer tenant.
    const other = await h.createTenant({ name: "T371 other" });
    const email = `t371-x-${randomUUID().slice(0, 8)}@example.com`;
    const theirs = other.company.id;
    const r = await owner.as.post("/api/firm/comms/send-email", {
      companyId: theirs,
      recipientEmail: email,
      subject: "s",
      body: "b",
    });
    expect(r.status, r.text).toBe(404);
    expect(await outboxCount(email)).toBe(0);
  });

  it("404s a whatsapp-channel template and an inactive template", async () => {
    const owner = await h.createTenant({ name: "T371 tmpl owner", firmRole: "firm_owner" });
    const email = `t371-t-${randomUUID().slice(0, 8)}@example.com`;
    const companyId = await nrClient(owner, "T371 Tmpl LLC", "en", email);
    for (const templateId of [await tmpl("whatsapp", true), await tmpl("email", false)]) {
      const r = await owner.as.post("/api/firm/comms/send-email", {
        companyId,
        recipientEmail: email,
        templateId,
      });
      expect(r.status, r.text).toBe(404);
    }
    expect(await outboxCount(email)).toBe(0);
  });
});
