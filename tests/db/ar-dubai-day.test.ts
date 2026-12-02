/**
 * AR-DUBAI-DAY (follow-up to #274): server overdue counts for invoices and VAT returns use the
 * Dubai business day, the aging rule (due day strictly before the Dubai day of today). Due dates
 * are stored either as Dubai day boundaries (2026-03-31T20:00:00Z is 1 April in Dubai) or as UTC
 * midnights (2026-04-01T00:00:00Z). At 10:00 Dubai on 1 April (06:00Z) an invoice or VAT return
 * due 1 April is not overdue and one due 31 March is. The old `due < now` check counted the
 * 1 April document overdue from 04:00 Dubai.
 */
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();

// 06:00Z = 10:00 in Dubai on 1 April 2026.
const MID_DAY_DUBAI = "2026-04-01T06:00:00.000Z";
const TODAY_BOUNDARY = "2026-03-31T20:00:00.000Z"; // 1 April in Dubai
const TODAY_UTC_MIDNIGHT = "2026-04-01T00:00:00.000Z"; // 1 April
const YESTERDAY_BOUNDARY = "2026-03-30T20:00:00.000Z"; // 31 March in Dubai
const YESTERDAY_UTC_MIDNIGHT = "2026-03-31T00:00:00.000Z"; // 31 March

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

/** A sent invoice (total 1,050) whose due date is stored as `due`; optionally fully paid. */
async function invoice(
  t: Tenant,
  companyId: string,
  due: string,
  opts: { paid?: boolean } = {}
): Promise<string> {
  const r = await t.as.post(`/api/companies/${companyId}/invoices`, {
    date: "2026-02-01",
    dueDate: "2026-02-15",
    customerName: "Dubai Day Customer",
    lines: [{ description: "Services", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(r.status, r.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${r.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  if (opts.paid) {
    const accts = await t.as.get(`/api/companies/${companyId}/accounts`);
    const bankId = accts.body.find((a: { code: string }) => a.code === "1020")?.id as string;
    const pay = await t.as.post(`/api/companies/${companyId}/invoices/${r.body.id}/payments`, {
      date: "2026-03-01",
      method: "bank",
      paymentAccountId: bankId,
      amount: 1050,
    });
    expect(pay.status, pay.text).toBe(201);
  }
  await h.sql(`UPDATE invoices SET due_date = $2 WHERE id = $1`, [r.body.id, due]);
  return r.body.id as string;
}

async function vatReturn(companyId: string, due: string, createdBy: string) {
  await h.sql(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
     VALUES ($1, '2026-01-01', '2026-03-31', $2, 'draft', $3)`,
    [companyId, due, createdBy]
  );
}

async function addTask(companyId: string, title: string, due: string) {
  await h.sql(
    `INSERT INTO compliance_tasks (company_id, title, category, status, due_date)
     VALUES ($1, $2, 'other', 'pending', $3)`,
    [companyId, title, due]
  );
}

describe("AR-DUBAI-DAY: reports A/R summary", () => {
  it.each([
    ["Dubai day boundary", TODAY_BOUNDARY, YESTERDAY_BOUNDARY],
    ["UTC midnight", TODAY_UTC_MIDNIGHT, YESTERDAY_UTC_MIDNIGHT],
  ])("due today is not overdue, due yesterday is (%s)", async (form, today, yesterday) => {
    restore = freezeTime(MID_DAY_DUBAI);
    const t = await h.createTenant({ name: `ArSummary ${form}` });
    const c = t.company.id;
    await invoice(t, c, today);
    await invoice(t, c, yesterday);
    await invoice(t, c, yesterday, { paid: true });

    const res = await t.as.get(`/api/companies/${c}/reports/balance-summaries`);
    expect(res.status, res.text).toBe(200);
    const [row] = res.body.customers as any[];
    // Two open invoices (2,100); only the one due 31 March (1,050) is overdue. The paid one has
    // no open balance and is not counted at all.
    expect(row.openBalance).toBeCloseTo(2100, 2);
    expect(row.overdueBalance).toBeCloseTo(1050, 2);
    expect(row.maxDaysOverdue).toBe(1);
  });

  it("a customer with only a document due today has no overdue balance", async () => {
    restore = freezeTime(MID_DAY_DUBAI);
    const t = await h.createTenant({ name: "ArSummaryToday" });
    await invoice(t, t.company.id, TODAY_BOUNDARY);
    const res = await t.as.get(`/api/companies/${t.company.id}/reports/balance-summaries`);
    const [row] = res.body.customers as any[];
    expect(row.openBalance).toBeCloseTo(1050, 2);
    expect(row.overdueBalance).toBe(0);
    expect(row.maxDaysOverdue).toBe(0);
  });
});

describe("AR-DUBAI-DAY: admin health", () => {
  it("counts only open invoices due before today; a task due today is the next deadline", async () => {
    restore = freezeTime(MID_DAY_DUBAI);
    const admin = await h.createTenant({ name: "ArHealthAdmin", isAdmin: true });
    const today = await h.createTenant({ name: "ArHealthToday" });
    const yesterday = await h.createTenant({ name: "ArHealthYesterday" });
    const paid = await h.createTenant({ name: "ArHealthPaid" });
    await invoice(today, today.company.id, TODAY_BOUNDARY);
    await invoice(yesterday, yesterday.company.id, YESTERDAY_BOUNDARY);
    await invoice(paid, paid.company.id, YESTERDAY_UTC_MIDNIGHT, { paid: true });
    await addTask(today.company.id, "Due today", TODAY_BOUNDARY);

    const res = await admin.as.get("/api/admin/clients/health-overview");
    expect(res.status, res.text).toBe(200);
    const byId = new Map((res.body as any[]).map((r) => [r.companyId, r]));
    expect(byId.get(today.company.id)?.outstandingInvoices).toBe(0);
    expect(byId.get(today.company.id)?.nextDeadline).toBe(TODAY_BOUNDARY);
    expect(byId.get(yesterday.company.id)?.outstandingInvoices).toBe(1);
    expect(byId.get(yesterday.company.id)?.status).toBe("attention");
    expect(byId.get(paid.company.id)?.outstandingInvoices).toBe(0);
    expect(byId.get(paid.company.id)?.status).toBe("healthy");
  });
});

describe("AR-DUBAI-DAY: firm analytics and command center", () => {
  it("client health summary, overview and chase list treat due today as not overdue", async () => {
    restore = freezeTime(MID_DAY_DUBAI);
    const owner = await h.createTenant({ name: "ArFirmOwner", firmRole: "firm_owner" });
    const mk = async (name: string) => {
      const r = await owner.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
      expect(r.status, r.text).toBe(201);
      return r.body.id as string;
    };
    const todayId = await mk("Ar Client Today");
    const yesterdayId = await mk("Ar Client Yesterday");
    const paidId = await mk("Ar Client Paid");
    const vatTodayId = await mk("Ar Client VAT Today");
    const vatYesterdayId = await mk("Ar Client VAT Yesterday");

    await invoice(owner, todayId, TODAY_BOUNDARY);
    const lateId = await invoice(owner, yesterdayId, YESTERDAY_BOUNDARY);
    await invoice(owner, paidId, YESTERDAY_UTC_MIDNIGHT, { paid: true });
    await vatReturn(vatTodayId, TODAY_BOUNDARY, owner.user.id);
    await vatReturn(vatYesterdayId, YESTERDAY_UTC_MIDNIGHT, owner.user.id);

    // One overdue invoice is "attention"; an overdue VAT return is "critical".
    const summary = await owner.as.get("/api/firm/analytics/client-health-summary");
    expect(summary.status, summary.text).toBe(200);
    expect(summary.body.healthDistribution).toEqual({ healthy: 3, attention: 1, critical: 1 });

    // Firm overview: needsAttention = clients with overdue A/R plus clients with an overdue VAT
    // return. Only the yesterday-invoice client and the yesterday-VAT client qualify.
    const overview = await owner.as.get("/api/firm/overview");
    expect(overview.status, overview.text).toBe(200);
    expect(overview.body.needsAttention).toBe(2);

    // Chase queue: only the invoice due the day before is picked up.
    const chase = await owner.as.post("/api/firm/command-center/batch/chase-payments", {
      companyIds: [todayId, yesterdayId, paidId],
    });
    expect(chase.status, chase.text).toBe(200);
    expect(chase.body.chasedInvoiceCount).toBe(1);
    expect(chase.body.invoices[0].id).toBe(lateId);
  });

  it("chase-payments lists open balances only and never touches reminder state", async () => {
    restore = freezeTime(MID_DAY_DUBAI);
    const owner = await h.createTenant({ name: "ArChaseOwner", firmRole: "firm_owner" });
    const r = await owner.as.post("/api/firm/clients", {
      name: "Ar Chase Client",
      trnVatNumber: "100000000000003",
    });
    expect(r.status, r.text).toBe(201);
    const companyId = r.body.id as string;
    const accts = await owner.as.get(`/api/companies/${companyId}/accounts`);
    const bankId = accts.body.find((a: { code: string }) => a.code === "1020")?.id as string;

    const offsetId = await invoice(owner, companyId, YESTERDAY_BOUNDARY);
    const partId = await invoice(owner, companyId, YESTERDAY_BOUNDARY);
    // Fully offset by a credit note, but the invoice row still says 'sent'.
    const cn = await owner.as.post(
      `/api/companies/${companyId}/invoices/${offsetId}/credit-note`,
      {}
    );
    expect(cn.status, cn.text).toBe(201);
    await h.sql(`UPDATE invoices SET status = 'sent' WHERE id = $1`, [offsetId]);
    const pay = await owner.as.post(`/api/companies/${companyId}/invoices/${partId}/payments`, {
      date: "2026-03-01",
      method: "bank",
      paymentAccountId: bankId,
      amount: 400,
    });
    expect(pay.status, pay.text).toBe(201);

    const chase = await owner.as.post("/api/firm/command-center/batch/chase-payments", {
      companyIds: [companyId],
    });
    expect(chase.status, chase.text).toBe(200);
    expect(chase.body.chasedInvoiceCount).toBe(1);
    expect(chase.body.invoices).toHaveLength(1);
    expect(chase.body.invoices[0].id).toBe(partId);
    expect(chase.body.invoices[0].baseCurrency).toBe("AED");
    expect(chase.body.invoices[0].openBalanceFils).toBe(65000);

    const rows = await h.sql(
      `SELECT reminder_count, last_reminder_sent_at FROM invoices WHERE id = ANY($1::uuid[])`,
      [[offsetId, partId]]
    );
    for (const row of rows) {
      expect(row.reminder_count).toBe(0);
      expect(row.last_reminder_sent_at).toBeNull();
    }
  });
});
