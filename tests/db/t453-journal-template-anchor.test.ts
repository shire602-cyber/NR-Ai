/**
 * T-453: a recurring journal template keeps its day-of-month anchor (the day of its first run).
 * Before the fix the 31 Jan occurrence advanced to 28 Feb and then stayed on the 28th for every
 * later month. The anchor is read from the earliest entry the template posted; a template that
 * has never run uses the day of its current next_run_on.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function newTemplate(t: Tenant, nextRunOn: string) {
  const a = await accountByCode(t, "1020");
  const b = await accountByCode(t, "3010");
  const r = await t.as.post(`/api/companies/${t.company.id}/journal-templates`, {
    name: "Anchored accrual",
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

const entries = async (t: Tenant) =>
  await h.sql<{ d: string; k: string }>(
    `SELECT to_char(date, 'YYYY-MM-DD') AS d, idempotency_key AS k FROM journal_entries
      WHERE company_id = $1 AND source = 'journal_template' ORDER BY date`,
    [t.company.id]
  );

const nextRun = async (id: string) =>
  (
    await h.sql<{ n: string }>(
      `SELECT to_char(next_run_on, 'YYYY-MM-DD') AS n FROM journal_templates WHERE id = $1`,
      [id]
    )
  )[0].n;

describe("T-453 journal template anchor day", () => {
  it("[T-453] a 31 Jan template posts on 28 Feb, 31 Mar, 30 Apr, 31 May", async () => {
    const t = await h.createTenant({ name: "T453Anchor31" });
    const tpl = await newTemplate(t, "2026-01-31");
    const { runDueJournalTemplates } = await import("../../server/ledger/templates");

    for (const today of ["2026-01-31", "2026-02-28", "2026-03-31", "2026-04-30", "2026-05-31"]) {
      expect(await runDueJournalTemplates(today)).toBe(1);
    }
    const rows = await entries(t);
    expect(rows.map((r) => r.d)).toEqual([
      "2026-01-31",
      "2026-02-28",
      "2026-03-31",
      "2026-04-30",
      "2026-05-31",
    ]);
    // The idempotency key format is unchanged.
    for (const r of rows) expect(r.k).toBe(`template:${tpl.id}:${r.d}`);
    expect(await nextRun(tpl.id)).toBe("2026-06-30");
  });

  it("[T-453] a 28th template stays on the 28th", async () => {
    const t = await h.createTenant({ name: "T453Anchor28" });
    const tpl = await newTemplate(t, "2026-01-28");
    const { runDueJournalTemplates } = await import("../../server/ledger/templates");

    for (const today of ["2026-01-28", "2026-02-28", "2026-03-28"]) {
      expect(await runDueJournalTemplates(today)).toBe(1);
    }
    expect((await entries(t)).map((r) => r.d)).toEqual(["2026-01-28", "2026-02-28", "2026-03-28"]);
    expect(await nextRun(tpl.id)).toBe("2026-04-28");
  });

  it("[T-453] a never-run template takes its anchor from next_run_on", async () => {
    const t = await h.createTenant({ name: "T453NeverRun" });
    const tpl = await newTemplate(t, "2026-01-31");
    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, "2026-01-31", t.user.id);
    const { runDueJournalTemplates } = await import("../../server/ledger/templates");

    // The first occurrence is skipped (locked), so no entry exists and the anchor is 31.
    expect(await runDueJournalTemplates("2026-01-31")).toBe(0);
    expect(await entries(t)).toEqual([]);
    expect(await nextRun(tpl.id)).toBe("2026-02-28");
    // The runner is global to the test database: pause this template so it is not due again
    // when later tests run the job for their own tenants.
    await h.sql(`UPDATE journal_templates SET is_active = false WHERE id = $1`, [tpl.id]);
  });

  it("[T-453] a locked-period skip keeps the anchor of the first posted run", async () => {
    const t = await h.createTenant({ name: "T453Skip" });
    const tpl = await newTemplate(t, "2026-01-31");
    const { runDueJournalTemplates } = await import("../../server/ledger/templates");
    expect(await runDueJournalTemplates("2026-01-31")).toBe(1);
    expect(await nextRun(tpl.id)).toBe("2026-02-28");

    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, "2026-02-28", t.user.id);
    expect(await runDueJournalTemplates("2026-02-28")).toBe(0);
    // 28 Feb was skipped; the next occurrence is 31 Mar, not 28 Mar.
    expect(await nextRun(tpl.id)).toBe("2026-03-31");
    expect(await runDueJournalTemplates("2026-03-31")).toBe(1);
    expect((await entries(t)).map((r) => r.d)).toEqual(["2026-01-31", "2026-03-31"]);
  });
});
