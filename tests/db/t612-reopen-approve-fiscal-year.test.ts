/**
 * T-612: approving a period reopen request for a closed fiscal year must reopen the year (reverse
 * the closing entry, mark fiscal_year_closes reopened) in the same transaction as the unlock.
 */
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness } from "./harness";

const h = useHarness();

async function closedYear() {
  const t = await h.createTenant();
  const base = `/api/companies/${t.company.id}`;
  await postJournalEntry(t, {
    date: "2025-03-10",
    lines: [
      { code: "1010", debit: 500 },
      { code: "4020", credit: 500 },
    ],
  });
  const s = await t.as.put(`${base}/month-end/settings`, {
    requireChecklistToLock: false,
    postYearEndClosingEntry: true,
  });
  expect(s.status, s.text).toBe(200);
  return { t, base };
}

describe("[T-612] approving a reopen request reopens the fiscal year", () => {
  it("reopens the year, reverses the closing entry and frees the period", async () => {
    const { t, base } = await closedYear();
    const close = await t.as.post(`${base}/month-end/year-end-close`, {
      fiscalYearEnd: "2025-12-31",
      reason: "T612",
    });
    expect(close.status, close.text).toBe(201);
    const closingEntryId = close.body.closingEntryId as string;
    expect(closingEntryId).toBeTruthy();

    const request = await t.as.post(`${base}/month-end/reopen-requests`, {
      periodEnd: "2025-12-31",
      reason: "Late adjustment",
    });
    expect(request.status, request.text).toBe(201);
    const approve = await t.as.post(
      `${base}/month-end/reopen-requests/${request.body.id}/approve`,
      {}
    );
    expect(approve.status, approve.text).toBe(200);

    const [fy] = await h.sql<{ status: string; closing_entry_id: string | null }>(
      `SELECT status, closing_entry_id FROM fiscal_year_closes WHERE company_id = $1 AND fiscal_year_end = '2025-12-31'`,
      [t.company.id]
    );
    expect(fy.status).toBe("reopened");
    expect(fy.closing_entry_id).toBeNull();

    const mirrors = await h.sql(
      `SELECT id FROM journal_entries WHERE company_id = $1 AND source_id = $2 AND entry_kind = 'year_end_close'`,
      [t.company.id, closingEntryId]
    );
    expect(mirrors).toHaveLength(1);

    const post = await postJournalEntry(t, {
      date: "2025-12-20",
      lines: [
        { code: "1010", debit: 10 },
        { code: "4020", credit: 10 },
      ],
    });
    expect(post).toBeTruthy();
    expect(approve.body.fiscalYear).toMatchObject({ status: "reopened" });
  });

  // Also holds on base (the unlock itself refuses a hard-closed year end); guards the new path.
  it("a hard-closed year is refused and nothing changes", async () => {
    const { t, base } = await closedYear();
    const close = await t.as.post(`${base}/month-end/year-end-close`, {
      fiscalYearEnd: "2025-12-31",
      hardClose: true,
      reason: "T612",
    });
    expect(close.status, close.text).toBe(201);
    const request = await t.as.post(`${base}/month-end/reopen-requests`, {
      periodEnd: "2025-12-31",
      reason: "Late adjustment",
    });
    expect(request.status, request.text).toBe(201);
    const approve = await t.as.post(
      `${base}/month-end/reopen-requests/${request.body.id}/approve`,
      {}
    );
    expect(approve.status, approve.text).toBe(403);
    const [fy] = await h.sql<{ status: string }>(
      `SELECT status FROM fiscal_year_closes WHERE company_id = $1`,
      [t.company.id]
    );
    expect(fy.status).toBe("closed");
    const [req] = await h.sql<{ status: string }>(
      `SELECT status FROM month_end_reopen_requests WHERE id = $1`,
      [request.body.id]
    );
    expect(req.status).toBe("pending");
  });

  it("a mid-year request inside a closed year unlocks only its own month, year stays closed", async () => {
    const { t, base } = await closedYear();
    const lock = await t.as.post(`${base}/month-end/lock-period`, {
      periodEnd: "2025-06-30",
      lockType: "soft",
    });
    expect(lock.status, lock.text).toBe(200);
    const close = await t.as.post(`${base}/month-end/year-end-close`, {
      fiscalYearEnd: "2025-12-31",
      reason: "T612",
    });
    expect(close.status, close.text).toBe(201);
    const request = await t.as.post(`${base}/month-end/reopen-requests`, {
      periodEnd: "2025-06-30",
      reason: "Mid-year fix",
    });
    expect(request.status, request.text).toBe(201);
    const approve = await t.as.post(
      `${base}/month-end/reopen-requests/${request.body.id}/approve`,
      {}
    );
    expect(approve.status, approve.text).toBe(200);
    expect(approve.body.fiscalYear).toBeNull();
    const [fy] = await h.sql<{ status: string; closing_entry_id: string | null }>(
      `SELECT status, closing_entry_id FROM fiscal_year_closes WHERE company_id = $1`,
      [t.company.id]
    );
    expect(fy.status).toBe("closed");
    expect(fy.closing_entry_id).toBe(close.body.closingEntryId);
    const mirrors = await h.sql(
      `SELECT id FROM journal_entries WHERE company_id = $1 AND source_id = $2 AND entry_kind = 'year_end_close'`,
      [t.company.id, close.body.closingEntryId]
    );
    expect(mirrors).toHaveLength(0);
  });
});
