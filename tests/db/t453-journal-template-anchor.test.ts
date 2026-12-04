/**
 * T-453: a month-end recurring journal template keeps following month ends. Before the fix the
 * 31 Jan occurrence advanced to 28 Feb and then stayed on the 28th for every later month.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function newTemplate(t: Tenant, nextRunOn: string) {
  const a = await accountByCode(t, "1020");
  const b = await accountByCode(t, "3010");
  const r = await t.as.post(`/api/companies/${t.company.id}/journal-templates`, {
    name: "Month-end accrual",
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

describe("T-453 journal template month-end anchor", () => {
  it("[T-453] a 31 Jan template posts on 28 Feb, 31 Mar, 30 Apr, 31 May", async () => {
    const t = await h.createTenant({ name: "T453Anchor" });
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
    const next = await h.sql<{ n: string }>(
      `SELECT to_char(next_run_on, 'YYYY-MM-DD') AS n FROM journal_templates WHERE id = $1`,
      [tpl.id]
    );
    expect(next[0].n).toBe("2026-06-30");
  });
});
