/**
 * T-533: a fiscal-year reopen must work when an account in the closing entry was archived after
 * the close. The mirror entry undoes an already-posted entry (a reversal in substance), so it
 * posts with allowInactiveAccounts; the original close still refuses archived accounts.
 */
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function setup(t: Tenant, code: string) {
  const base = `/api/companies/${t.company.id}`;
  const exp = await t.as.post(`${base}/accounts`, {
    code,
    nameEn: `T533 ${code}`,
    type: "expense",
  });
  expect(exp.status, exp.text).toBeLessThan(300);
  const expenseId = exp.body.id as string;
  await postJournalEntry(t, {
    date: "2025-03-10",
    lines: [
      { code: "1010", debit: 500 },
      { code: "4020", credit: 500 },
    ],
  });
  await postJournalEntry(t, {
    date: "2025-04-10",
    lines: [
      { accountId: expenseId, debit: 200 },
      { code: "1010", credit: 200 },
    ],
  });
  const s = await t.as.put(`${base}/month-end/settings`, {
    requireChecklistToLock: false,
    postYearEndClosingEntry: true,
  });
  expect(s.status, s.text).toBe(200);
  return { base, expenseId };
}

const isArchived = async (id: string) =>
  (await h.sql<{ is_archived: boolean }>(`SELECT is_archived FROM accounts WHERE id = $1`, [id]))[0]
    .is_archived;

describe("[T-533] fiscal-year reopen with an archived account", () => {
  it("reopens after the expense account is archived; the mirror posts and the account stays archived", async () => {
    const t = await h.createTenant();
    const { base, expenseId } = await setup(t, "9533");
    const close = await t.as.post(`${base}/month-end/year-end-close`, {
      fiscalYearEnd: "2025-12-31",
      reason: "T533",
    });
    expect(close.status, close.text).toBe(201);
    expect(close.body.closingEntryId).toBeTruthy();

    // The T-510 guard (accounts.routes.ts) checks the balance only for asset, liability and
    // equity accounts, so an income or expense account archives at any balance.
    const arch = await t.as.post(`/api/accounts/${expenseId}/archive`, {});
    expect(arch.status, arch.text).toBe(200);

    const reopen = await t.as.post(`${base}/month-end/year-end-close/reopen`, {
      fiscalYearEnd: "2025-12-31",
      reason: "T533 restatement",
    });
    expect(reopen.status, reopen.text).toBe(200);

    const mirror = await h.sql<{ id: string; n: string }>(
      `SELECT je.id, (SELECT COUNT(*) FROM journal_lines jl WHERE jl.entry_id = je.id AND jl.account_id = $2)::text AS n
         FROM journal_entries je
        WHERE je.company_id = $1 AND je.source_id = $3 AND je.entry_kind = 'year_end_close'`,
      [t.company.id, expenseId, close.body.closingEntryId]
    );
    expect(mirror).toHaveLength(1);
    expect(Number(mirror[0].n)).toBe(1);
    expect(await isArchived(expenseId)).toBe(true);
  });

  it("re-closing a reopened year with an archived account is refused (restore the account first)", async () => {
    const t = await h.createTenant();
    const { base, expenseId } = await setup(t, "9535");
    const body = { fiscalYearEnd: "2025-12-31", reason: "T540" };
    const close = await t.as.post(`${base}/month-end/year-end-close`, body);
    expect(close.status, close.text).toBe(201);
    expect((await t.as.post(`/api/accounts/${expenseId}/archive`, {})).status).toBe(200);
    const reopen = await t.as.post(`${base}/month-end/year-end-close/reopen`, body);
    expect(reopen.status, reopen.text).toBe(200);

    const countCloses = async () =>
      (
        await h.sql(
          `SELECT 1 FROM journal_entries WHERE company_id = $1 AND entry_kind = 'year_end_close'`,
          [t.company.id]
        )
      ).length;
    const before = await countCloses();

    const again = await t.as.post(`${base}/month-end/year-end-close`, body);
    expect(again.status, again.text).toBe(422);
    expect(JSON.stringify(again.body)).toMatch(/ACCOUNT_INACTIVE/);
    expect(JSON.stringify(again.body)).toMatch(/inactive or archived/i);
    expect(await countCloses()).toBe(before);
  });

  it("the close itself still refuses an account archived before it", async () => {
    const t = await h.createTenant();
    const { base, expenseId } = await setup(t, "9534");
    expect((await t.as.post(`/api/accounts/${expenseId}/archive`, {})).status).toBe(200);
    const close = await t.as.post(`${base}/month-end/year-end-close`, {
      fiscalYearEnd: "2025-12-31",
      reason: "T533",
    });
    expect(close.status).toBeGreaterThanOrEqual(400);
    expect(JSON.stringify(close.body)).toMatch(/inactive or archived/i);
    const rows = await h.sql(
      `SELECT 1 FROM journal_entries WHERE company_id = $1 AND entry_kind = 'year_end_close'`,
      [t.company.id]
    );
    expect(rows).toHaveLength(0);
  });
});
