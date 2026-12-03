/**
 * T-329: a recurring journal template whose due date falls in a locked period must not stall
 * forever. The occurrence is skipped (nothing posts into the locked month), next_run_on moves to
 * the next occurrence and the automation run is recorded as failed, naming the skipped date.
 * Recurring bills follow the same rule in their nightly runner.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function newTemplate(t: Tenant, nextRunOn: string) {
  const a = await accountByCode(t, "1020");
  const b = await accountByCode(t, "3010");
  const r = await t.as.post(`/api/companies/${t.company.id}/journal-templates`, {
    name: "Monthly accrual",
    frequency: "monthly",
    nextRunOn,
    lines: [
      { accountId: a.id, debit: "300.00" },
      { accountId: b.id, credit: "300.00" },
    ],
  });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string };
}

const entryDates = async (t: Tenant) =>
  (
    await h.sql<{ d: string }>(
      `SELECT to_char(date, 'YYYY-MM-DD') AS d FROM journal_entries
        WHERE company_id = $1 AND source = 'journal_template' ORDER BY date`,
      [t.company.id]
    )
  ).map((r) => r.d);

const nextRun = async (id: string) =>
  (
    await h.sql<{ n: string }>(
      `SELECT to_char(next_run_on, 'YYYY-MM-DD') AS n FROM journal_templates WHERE id = $1`,
      [id]
    )
  )[0].n;

const lastRun = async (t: Tenant, key: string) =>
  (
    await h.sql<{ last_status: string; last_error: string | null }>(
      `SELECT last_status, last_error FROM company_automation_settings
        WHERE company_id = $1 AND automation_key = $2`,
      [t.company.id, key]
    )
  )[0];

const skipAudits = async (t: Tenant, action: string) =>
  await h.sql<{ resource_id: string; details: Record<string, unknown> }>(
    `SELECT resource_id, details::jsonb AS details FROM audit_logs
      WHERE company_id = $1 AND action = $2 ORDER BY created_at`,
    [t.company.id, action]
  );

describe("T-329 recurring journal templates and locked periods", () => {
  it("[T-329] postJournal into a hard-locked month throws PERIOD_LOCKED", async () => {
    const t = await h.createTenant({ name: "T329Proof" });
    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, "2026-02-28", t.user.id);
    const { postJournal } = await import("../../server/ledger/kernel");
    const a = await accountByCode(t, "1020");
    const b = await accountByCode(t, "3010");
    const err = await postJournal(
      {
        companyId: t.company.id,
        date: "2026-02-10",
        memo: "x",
        source: "journal_template",
        status: "posted",
        lines: [
          { accountId: a.id, debit: "10.00" },
          { accountId: b.id, credit: "10.00" },
        ],
      },
      { actorId: t.user.id }
    ).catch((e) => e);
    expect((err as { code?: string }).code).toBe("PERIOD_LOCKED");
  });

  it("[T-329] a locked due date is skipped, recorded, and the next occurrence posts once", async () => {
    const t = await h.createTenant({ name: "T329Skip" });
    const tpl = await newTemplate(t, "2026-02-10");
    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, "2026-02-28", t.user.id);
    const { runDueJournalTemplates } = await import("../../server/ledger/templates");

    expect(await runDueJournalTemplates("2026-02-20")).toBe(0);
    expect(await entryDates(t)).toEqual([]);
    expect(await nextRun(tpl.id)).toBe("2026-03-10");
    const run = await lastRun(t, "recurringJournals");
    expect(run.last_status).toBe("failed");
    expect(run.last_error).toContain("2026-02-10");
    expect(run.last_error).toMatch(/locked/);
    expect(await skipAudits(t, "journal.template_occurrence_skipped")).toEqual([
      expect.objectContaining({
        resource_id: tpl.id,
        details: expect.objectContaining({
          companyId: t.company.id,
          skippedDate: "2026-02-10",
          lockCode: "PERIOD_LOCKED",
        }),
      }),
    ]);

    expect(await runDueJournalTemplates("2026-03-11")).toBe(1);
    expect(await entryDates(t)).toEqual(["2026-03-10"]);
    expect(await nextRun(tpl.id)).toBe("2026-04-10");
    expect((await lastRun(t, "recurringJournals")).last_status).toBe("ok");

    expect(await runDueJournalTemplates("2026-03-11")).toBe(0);
    expect(await entryDates(t)).toEqual(["2026-03-10"]);
  });

  it("[T-329] catch-up skips every locked occurrence and still posts the open ones", async () => {
    const t = await h.createTenant({ name: "T329Catchup" });
    const tpl = await newTemplate(t, "2026-01-10");
    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, "2026-02-28", t.user.id);
    const { runDueJournalTemplates } = await import("../../server/ledger/templates");
    expect(await runDueJournalTemplates("2026-03-15")).toBe(1);
    expect(await entryDates(t)).toEqual(["2026-03-10"]);
    expect(await nextRun(tpl.id)).toBe("2026-04-10");
    const run = await lastRun(t, "recurringJournals");
    expect(run.last_status).toBe("failed");
    expect(run.last_error).toContain("2026-01-10");
    expect(run.last_error).toContain("2026-02-10");
  });
});

describe("T-329 soft locks and mixed failures", () => {
  it("[T-329] a soft-locked due date is skipped like a hard lock (scheduler has no override)", async () => {
    const t = await h.createTenant({ name: "T329Soft" });
    const tpl = await newTemplate(t, "2026-02-10");
    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, "2026-02-28", t.user.id, { lockType: "soft" });
    const { runDueJournalTemplates } = await import("../../server/ledger/templates");
    expect(await runDueJournalTemplates("2026-02-20")).toBe(0);
    expect(await entryDates(t)).toEqual([]);
    expect(await nextRun(tpl.id)).toBe("2026-03-10");
    expect((await lastRun(t, "recurringJournals")).last_error).toContain("2026-02-10");
    const audits = await skipAudits(t, "journal.template_occurrence_skipped");
    expect(audits).toHaveLength(1);
    expect(audits[0].details).toMatchObject({ lockCode: "PERIOD_SOFT_LOCKED" });
  });

  it("[T-329] a skip followed by a non-lock failure in the same run keeps both messages", async () => {
    const t = await h.createTenant({ name: "T329Mixed" });
    const locked = await newTemplate(t, "2026-02-10");
    const failing = await newTemplate(t, "2026-03-05");
    // The second template references an account that no longer exists, so posting it fails
    // with something other than a period lock.
    await h.sql(
      `UPDATE journal_templates SET lines = '[{"accountId":"00000000-0000-0000-0000-000000000000","debit":"300.00"},{"accountId":"00000000-0000-0000-0000-000000000000","credit":"300.00"}]'::jsonb WHERE id = $1`,
      [failing.id]
    );
    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, "2026-02-28", t.user.id);
    const { runDueJournalTemplates } = await import("../../server/ledger/templates");
    await runDueJournalTemplates("2026-03-15");
    // Feb is skipped, Mar 10 is open and posts, so the next occurrence is Apr 10.
    expect(await nextRun(locked.id)).toBe("2026-04-10");
    const run = await lastRun(t, "recurringJournals");
    expect(run.last_status).toBe("failed");
    expect(run.last_error).toContain("2026-02-10");
    expect(run.last_error).toMatch(/locked/);
    // plus the failure message of the second template, which comes first (anything that is not
    // the skip notice); the retryable error must survive the 500-char cut.
    const skipNotice = /Template "[^"]*" was not posted for 2026-02-10[^;]*/;
    expect(skipNotice.test(run.last_error ?? "")).toBe(true);
    const rest = (run.last_error ?? "").replace(skipNotice, "").replace(/^[;\s]+|[;\s]+$/g, "");
    expect(rest.length).toBeGreaterThan(0);
    expect(rest).not.toMatch(/locked/);
  });
});

describe("T-329 recurring bills and locked periods", () => {
  it("[T-329] the nightly runner skips a locked occurrence and creates the next one", async () => {
    const t = await h.createTenant({ name: "T329Bills" });
    const rb = await t.as.post(`/api/companies/${t.company.id}/recurring-bills`, {
      name: "Rent",
      frequency: "monthly",
      next_run_on: "2026-02-01",
      template: {
        vendor_name: "Landlord",
        line_items: [{ description: "Rent", quantity: 1, unit_price: 100, vat_rate: 5 }],
      },
    });
    expect(rb.status, rb.text).toBe(201);
    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, "2026-02-28", t.user.id);
    const { runDueRecurringBills } = await import("../../server/services/bill-payment.service");
    expect(await runDueRecurringBills("2026-02-10")).toBe(0);
    const [r1] = await h.sql<{ n: string; last_bill_id: string | null }>(
      `SELECT next_run_on::text AS n, last_bill_id FROM recurring_bills WHERE id = $1`,
      [rb.body.id]
    );
    expect(r1).toEqual({ n: "2026-03-01", last_bill_id: null });
    const run = await lastRun(t, "recurringBills");
    expect(run.last_status).toBe("failed");
    expect(run.last_error).toContain("2026-02-01");
    expect(await skipAudits(t, "bill.recurring_occurrence_skipped")).toEqual([
      expect.objectContaining({
        resource_id: rb.body.id,
        details: expect.objectContaining({ skippedDate: "2026-02-01", companyId: t.company.id }),
      }),
    ]);
    expect(await runDueRecurringBills("2026-03-02")).toBe(1);
  });
});
