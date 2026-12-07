import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import { dubaiDaysAgo } from "../helpers/dates";

const h = useHarness();

type Tenant = Awaited<ReturnType<typeof h.createTenant>>;

/** An issued invoice already past due by `daysOverdue` days. */
async function overdueInvoice(t: Tenant, label: string, daysOverdue: number): Promise<string> {
  const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: `T663 ${label}`,
    date: dubaiDaysAgo(daysOverdue + 5),
    lines: [{ description: "Line", quantity: 1, unitPrice: 100, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  const issued = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  await h.sql(`UPDATE invoices SET due_date = $2::date WHERE id = $1`, [
    inv.body.id,
    dubaiDaysAgo(daysOverdue),
  ]);
  return inv.body.id;
}

const notifiedIds = async (ids: string[]) =>
  (
    await h.sql<{ related_entity_id: string }>(
      `SELECT DISTINCT related_entity_id FROM notifications
        WHERE event_key = ANY($1::text[])`,
      [ids.map((id) => `invoice.overdue:${id}`)]
    )
  ).map((r) => r.related_entity_id);

const notificationCount = async (id: string) =>
  (
    await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM notifications WHERE event_key = $1`,
      [`invoice.overdue:${id}`]
    )
  )[0].n;

describe("T-663 overdue-invoice scan does not starve newer invoices", () => {
  it("skips already-notified invoices, so the window moves on, and never double-notifies", async () => {
    const { scanOverdueInvoices } =
      await import("../../server/services/notification-engine.service");
    const t = await h.createTenant({ name: "T663 window" });
    const old = [
      await overdueInvoice(t, "old1", 90),
      await overdueInvoice(t, "old2", 89),
      await overdueInvoice(t, "old3", 88),
    ];
    // The oldest three fill the whole batch and are notified first.
    expect(await scanOverdueInvoices(new Date(), { batchSize: 3 })).toBeGreaterThanOrEqual(3);
    expect((await notifiedIds(old)).sort()).toEqual([...old].sort());

    const newest = await overdueInvoice(t, "newest", 2);
    const second = await scanOverdueInvoices(new Date(), { batchSize: 3 });
    expect(second).toBe(1);
    expect(await notifiedIds([newest])).toEqual([newest]);

    // Re-running notifies nobody again and leaves one row per invoice and recipient.
    expect(await scanOverdueInvoices(new Date(), { batchSize: 3 })).toBe(0);
    const recipients = (
      await h.sql<{ n: string }>(
        `SELECT count(*)::text AS n FROM company_users WHERE company_id = $1`,
        [t.company.id]
      )
    )[0].n;
    for (const id of [...old, newest]) expect(await notificationCount(id)).toBe(recipients);
  });

  it("invoices that can never be notified do not pin the window", async () => {
    const { scanOverdueInvoices } =
      await import("../../server/services/notification-engine.service");
    // Company A: its only user has in-app alerts off, so no notification row is ever written.
    const quiet = await h.createTenant({ name: "T663 quiet" });
    await h.sql(
      `INSERT INTO notification_preferences (user_id, in_app_enabled) VALUES ($1, false)`,
      [quiet.user.id]
    );
    await overdueInvoice(quiet, "q1", 120);
    await overdueInvoice(quiet, "q2", 119);
    await overdueInvoice(quiet, "q3", 118);
    // Company B has a newer overdue invoice behind them.
    const live = await h.createSecondTenant({ name: "T663 live" });
    const newer = await overdueInvoice(live, "newer", 1);
    await scanOverdueInvoices(new Date(), { batchSize: 2 });
    expect(await notifiedIds([newer])).toEqual([newer]);
    // Tenancy: the notification belongs to the invoice's own company.
    const rows = await h.sql<{ company_id: string }>(
      `SELECT company_id FROM notifications WHERE event_key = $1`,
      [`invoice.overdue:${newer}`]
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.company_id === live.company.id)).toBe(true);
  });
});
