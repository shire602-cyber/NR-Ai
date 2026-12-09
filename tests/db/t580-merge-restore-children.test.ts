/**
 * T-580: a merge restore keeps the live line set of a parent that still exists. A draft journal
 * entry is backed up, edited (the kernel replaces its lines with new ids) and posted; merging the
 * backup must not add the old lines back. A parent deleted live comes back with its children.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, ledgerTotals, useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

async function setup() {
  const t = await h.createTenant({ name: "T580" });
  const cash = (await accountByCode(t, "1020")).id;
  const capital = (await accountByCode(t, "3010")).id;
  const draft = await t.as.post(`/api/companies/${t.company.id}/journal`, {
    date: dubaiToday(),
    memo: "T-580 draft",
    status: "draft",
    lines: [
      { accountId: cash, debit: 100, credit: 0 },
      { accountId: capital, debit: 0, credit: 100 },
    ],
  });
  expect(draft.status, draft.text).toBeLessThan(300);
  const id = draft.body.id as string;
  const backup = await t.as.post(`/api/companies/${t.company.id}/backups`, { name: "T-580" });
  expect(backup.status, backup.text).toBe(201);
  return { t, cash, capital, id, backupId: backup.body.id as string };
}

const lineIds = async (entryId: string) =>
  (
    await h.sql<{ id: string }>(`SELECT id FROM journal_lines WHERE entry_id = $1 ORDER BY id`, [
      entryId,
    ])
  ).map((r) => r.id);

async function merge(t: Tenant, backupId: string) {
  const r = await t.as.post(`/api/backups/${backupId}/restore`, {
    mode: "merge",
    confirmRestore: true,
  });
  expect(r.status, r.text).toBe(200);
}

describe("T-580 merge restore and child rows", () => {
  it("does not resurrect the old lines of a draft that was edited and posted", async () => {
    const { t, cash, capital, id, backupId } = await setup();
    const edit = await t.as.put(`/api/journal/${id}`, {
      date: dubaiToday(),
      memo: "T-580 edited",
      status: "posted",
      lines: [
        { accountId: cash, debit: 250, credit: 0 },
        { accountId: capital, debit: 0, credit: 250 },
      ],
    });
    expect(edit.status, edit.text).toBeLessThan(300);
    const live = await lineIds(id);
    expect(live).toHaveLength(2);

    await merge(t, backupId);

    expect(await lineIds(id)).toEqual(live);
    const sums = await h.sql<{ d: string; c: string }>(
      `SELECT SUM(debit)::text d, SUM(credit)::text c FROM journal_lines WHERE entry_id = $1`,
      [id]
    );
    expect(Number(sums[0].d)).toBe(Number(sums[0].c));
    const totals = await ledgerTotals(t.company.id);
    expect(totals.debit).toBe(totals.credit);
  });

  it("restores a parent deleted live together with its children", async () => {
    const { t, id, backupId } = await setup();
    const original = await lineIds(id);
    expect(original).toHaveLength(2);
    const del = await t.as.delete(`/api/journal/${id}`);
    expect(del.status, del.text).toBeLessThan(300);
    expect(await lineIds(id)).toHaveLength(0);

    await merge(t, backupId);

    const [entry] = await h.sql<{ id: string }>(`SELECT id FROM journal_entries WHERE id = $1`, [
      id,
    ]);
    expect(entry.id).toBe(id);
    expect(await lineIds(id)).toEqual(original);
  });

  it("does not re-add payroll_items of a live run that was recalculated", async () => {
    const t = await h.createTenant({ name: "T580 payroll" });
    const [emp] = await h.sql<{ id: string }>(
      `INSERT INTO employees (company_id, full_name) VALUES ($1, 'T-580 Employee') RETURNING id`,
      [t.company.id]
    );
    const [run] = await h.sql<{ id: string }>(
      `INSERT INTO payroll_runs (company_id, period_month, period_year) VALUES ($1, 1, 2026) RETURNING id`,
      [t.company.id]
    );
    await h.sql(
      `INSERT INTO payroll_items (payroll_run_id, employee_id, basic_salary) VALUES ($1, $2, 1000)`,
      [run.id, emp.id]
    );
    const backup = await t.as.post(`/api/companies/${t.company.id}/backups`, { name: "T-580 p" });
    expect(backup.status, backup.text).toBe(201);
    // Recalculation replaces the items with new ids.
    await h.sql(`DELETE FROM payroll_items WHERE payroll_run_id = $1`, [run.id]);
    await h.sql(
      `INSERT INTO payroll_items (payroll_run_id, employee_id, basic_salary) VALUES ($1, $2, 1200)`,
      [run.id, emp.id]
    );
    const items = () =>
      h.sql<{ id: string }>(`SELECT id FROM payroll_items WHERE payroll_run_id = $1 ORDER BY id`, [
        run.id,
      ]);
    const live = await items();

    await merge(t, backup.body.id as string);

    expect(await items()).toEqual(live);
  });
});
