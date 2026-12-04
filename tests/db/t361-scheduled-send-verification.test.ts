/**
 * T-361: sends driven by the scheduler (dunning, scheduled report delivery, recurring-invoice
 * auto-send) must respect sender email verification like the route gate does. An unverified
 * owner (past the grace period, provider configured) gets no customer email and an audit entry;
 * the job itself carries on. After verification the email is enqueued.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();
const DAY = 86_400_000;
const SUB = "owner-weekly-executive-delivery";

afterEach(async () => {
  vi.unstubAllEnvs();
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride(null);
});

/** Turn the gate on. Called after seeding: the issue routes are themselves gated. */
async function enforceVerification() {
  vi.stubEnv("RESEND_API_KEY", "re_test_key");
  vi.stubEnv("EMAIL_VERIFICATION_GRACE_DAYS", "0");
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride({
    name: "test",
    send: (async () => ({ providerMessageId: "msg-t361" })) as never,
  });
}

const verify = (t: Tenant) =>
  h.sql(`UPDATE users SET email_verified = true, email_verified_at = now() WHERE id = $1`, [
    t.user.id,
  ]);

const blockedAudits = (companyId: string) =>
  h.sql<{ resource_id: string }>(
    `SELECT resource_id FROM audit_logs WHERE company_id = $1
        AND action = 'email.scheduled_send_blocked_unverified'`,
    [companyId]
  );

async function overdueInvoice(t: Tenant, contactId: string) {
  const date = new Date(Date.now() - 35 * DAY).toISOString().slice(0, 10);
  const c = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    contactId,
    date,
    lines: [{ description: "Retainer", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(c.status, c.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  await h.sql(`UPDATE invoices SET due_date = now() - interval '5 days' WHERE id = $1`, [
    c.body.id,
  ]);
  return c.body.id as string;
}

const outboxFor = (entityId: string) =>
  h.sql<{ id: string }>(`SELECT id FROM email_outbox WHERE related_entity_id = $1`, [entityId]);

describe("T-361 scheduled sends respect email verification", () => {
  it("dunning: no reminder email while the owner is unverified, one after", async () => {
    const t = await h.createTenant();
    const contact = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
      name: "Slow Payer",
      email: "ap@slowpayer.example",
    });
    expect(contact.status, contact.text).toBeLessThan(300);
    const first = await overdueInvoice(t, contact.body.id);
    const later = await overdueInvoice(t, contact.body.id);
    const rule = await t.as.post(`/api/companies/${t.company.id}/reminder-settings`, {
      reminderType: "invoice_overdue",
      isEnabled: true,
      daysAfterDue: 1,
      sendEmail: true,
      sendInApp: false,
      sendSms: false,
      attachPdf: false,
    });
    expect(rule.status, rule.text).toBe(200);
    await enforceVerification();
    const { runDunningScan } = await import("../../server/services/scheduler.service");

    // Only the first invoice is due while unverified; the second is held back until later.
    await h.sql(`UPDATE invoices SET due_date = now() + interval '30 days' WHERE id = $1`, [later]);
    const blocked = await runDunningScan(new Date());
    expect(blocked.failed).toBe(0);
    expect(blocked.skipped).toBeGreaterThanOrEqual(1);
    expect(await outboxFor(first)).toEqual([]);
    expect(await blockedAudits(t.company.id)).toEqual([{ resource_id: first }]);

    await verify(t);
    await h.sql(`UPDATE invoices SET due_date = now() - interval '5 days' WHERE id = $1`, [later]);
    await runDunningScan(new Date());
    expect(await outboxFor(later)).toHaveLength(1);
  });

  it("recurring auto-send: the invoice is still issued, the email waits for verification", async () => {
    const t = await h.createTenant();
    const template = (customerName: string) =>
      t.as.post(`/api/companies/${t.company.id}/recurring-invoices`, {
        customerName,
        frequency: "monthly",
        startDate: dubaiToday(),
        autoIssue: true,
        autoSend: true,
        sendToEmail: "ap@recurring.example",
        lines: [{ description: "Retainer", quantity: 1, unitPrice: 1000, vatRate: 0.05 }],
      });
    const { generateDueRecurringInvoices } =
      await import("../../server/services/scheduler.service");
    const generated = async (name: string) => {
      const [row] = await h.sql<{ id: string; status: string }>(
        `SELECT id, status FROM invoices WHERE company_id = $1 AND customer_name = $2`,
        [t.company.id, name]
      );
      return row;
    };

    expect((await template("Unverified Co")).status).toBe(200);
    await enforceVerification();
    await generateDueRecurringInvoices();
    const inv = await generated("Unverified Co");
    expect(inv).toBeDefined();
    expect(inv.status).toBe("sent");
    expect(await outboxFor(inv.id)).toEqual([]);
    expect(await blockedAudits(t.company.id)).toEqual([{ resource_id: inv.id }]);
    const [row] = await h.sql<{ last_run_status: string; last_run_message: string }>(
      `SELECT last_run_status, last_run_message FROM recurring_invoices WHERE company_id = $1`,
      [t.company.id]
    );
    expect(row.last_run_status).toBe("issued_not_sent");
    expect(row.last_run_message).toMatch(/verify/i);

    await verify(t);
    expect((await template("Verified Co")).status).toBe(200);
    await generateDueRecurringInvoices();
    const sent = await generated("Verified Co");
    expect(sent.status).toBe("sent");
    expect(await outboxFor(sent.id)).toHaveLength(1);
  });

  // The manual queue route is itself behind the route gate (T-355: 403 EMAIL_VERIFICATION_REQUIRED
  // for a restricted owner), so the blocked run is produced by the scheduler tick, which is the
  // path T-361 gates inside executeReportDeliveryRun. A Monday after 08:00 UTC: the owner weekly
  // executive pack is due.
  const MONDAY = new Date("2026-06-22T09:00:00.000Z");
  const queue = (t: Tenant, body: object = {}) =>
    t.as.post(`/api/companies/${t.company.id}/report-delivery/subscriptions/${SUB}/queue`, body);
  const scan = async (now: Date) => {
    const { scanDueReportDeliveries } =
      await import("../../server/services/report-delivery-scheduler.service");
    await scanDueReportDeliveries(now);
  };
  const runsFor = (companyId: string) =>
    h.sql<{ id: string; status: string; blocked_reason: string | null }>(
      `SELECT id, status, blocked_reason FROM company_report_delivery_runs
       WHERE company_id = $1 AND subscription_id = $2 ORDER BY created_at`,
      [companyId, SUB]
    );

  it("report delivery: the scheduled run is blocked while the owner is unverified, sent after", async () => {
    const t = await h.createTenant();
    await enforceVerification();

    await scan(MONDAY);
    const runs = await runsFor(t.company.id);
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ status: "blocked", blocked_reason: "email_unverified" });
    expect(await outboxFor(runs[0].id)).toEqual([]);
    // The tick also holds back other mail for this unverified owner; assert this run's entry.
    expect(await blockedAudits(t.company.id)).toContainEqual({ resource_id: runs[0].id });

    // The manual route refuses the restricted owner outright (route gate).
    const refused = await queue(t);
    expect(refused.status, refused.text).toBe(403);
    expect(refused.body.code).toBe("EMAIL_VERIFICATION_REQUIRED");

    await verify(t);
    const ok = await queue(t, { acknowledgeHandoffGaps: true });
    expect(ok.status, ok.text).toBe(201);
    expect(ok.body.run.status).toBe("sent");
    expect(await outboxFor(ok.body.run.id)).toHaveLength(1);
  });

  it("report delivery: a blocked run does not stall the schedule, and resumes after verification", async () => {
    const t = await h.createTenant();
    await enforceVerification();
    await scan(MONDAY);
    const [blocked] = await runsFor(t.company.id);
    expect(blocked.blocked_reason).toBe("email_unverified");

    // No acknowledgement needed: the blocked run is not a handoff gap.
    await verify(t);
    const again = await queue(t);
    expect(again.status, again.text).toBe(201);
    expect(again.body.run.status).toBe("sent");
  });

  it("any unrestricted owner lets the send through (two owners, one unverified)", async () => {
    const t = await h.createTenant();
    await enforceVerification();
    const { canCompanySendExternalEmail } =
      await import("../../server/services/security/scheduled-send-gate");
    const rows = await h.sql<{ id: string }>(
      `INSERT INTO users (id, email, name, password_hash, email_verified, created_at)
       VALUES (gen_random_uuid(), 'second-owner-t361@example.com', 'Second Owner', 'x', true, now() - interval '90 days')
       RETURNING id`
    );
    await h.sql(
      `INSERT INTO company_users (id, company_id, user_id, role) VALUES (gen_random_uuid(), $1, $2, 'owner')`,
      [t.company.id, rows[0].id]
    );
    const decision = await canCompanySendExternalEmail(t.company.id);
    expect(decision.allowed).toBe(true);
    expect(decision.userId).toBe(rows[0].id);
  });
});
