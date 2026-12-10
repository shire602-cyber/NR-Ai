/**
 * Dashboard invoice summary (T-1052): the few rows and counts the dashboard shows, so it no
 * longer downloads every invoice. Same rules the client applied to the full list:
 *  - recent rows: the same query as the invoice list (`date` desc), first 4;
 *  - draftCount: status "draft";
 *  - openCount / overdueCount: sent or partial, not a credit note, and still owing under the
 *    settlement rule (`getInvoiceBalances`, never copied SQL); overdue = due day (calendar day)
 *    before today;
 *  - needsYouOverdueCount: the looser Needs-you rule (sent or partial and the due date's UTC day
 *    before today), kept as is because the strip counted it that way.
 * Everything is scoped to the company; the route applies the same access checks as the list.
 */
import { pool } from "../db";
import { storage } from "../storage";
import { calendarDateKey, uaeToday } from "../../shared/uae-date";
import { getInvoiceBalances } from "./invoice-balances";

export const DASHBOARD_RECENT_INVOICE_COUNT = 4;
const OPEN_STATUSES = ["sent", "partial"];

export interface DashboardInvoiceSummary {
  recent: Array<Record<string, unknown>>;
  totalCount: number;
  draftCount: number;
  openCount: number;
  overdueCount: number;
  needsYouOverdueCount: number;
}

const dayOf = (value: unknown): string =>
  value instanceof Date ? value.toISOString().slice(0, 10) : String(value ?? "").slice(0, 10);

export async function getDashboardInvoiceSummary(
  companyId: string,
  today: string = uaeToday()
): Promise<DashboardInvoiceSummary> {
  const [recentRows, totals, openRows] = await Promise.all([
    storage.getInvoicesSummaryByCompanyId(companyId, {
      limit: DASHBOARD_RECENT_INVOICE_COUNT,
      offset: 0,
    }),
    pool.query(
      `SELECT COUNT(*)::int AS total, COUNT(*) FILTER (WHERE status = 'draft')::int AS drafts
         FROM invoices WHERE company_id = $1`,
      [companyId]
    ),
    pool.query(
      `SELECT id, due_date, invoice_type FROM invoices
        WHERE company_id = $1 AND status = ANY($2::text[])`,
      [companyId, OPEN_STATUSES]
    ),
  ]);
  const balanceIds = new Set<string>(recentRows.map((r) => r.id));
  for (const r of openRows.rows) if (r.invoice_type !== "credit_note") balanceIds.add(String(r.id));
  const balances = await getInvoiceBalances(companyId, [...balanceIds]);
  const recentBalances = balances;

  let openCount = 0;
  let overdueCount = 0;
  let needsYouOverdueCount = 0;
  for (const row of openRows.rows) {
    if (row.due_date && dayOf(row.due_date) !== "" && dayOf(row.due_date) < today) {
      needsYouOverdueCount += 1;
    }
    if (row.invoice_type === "credit_note") continue;
    const open = balances.get(String(row.id))?.openBalance ?? 0;
    if (!(open > 0)) continue;
    openCount += 1;
    const due = row.due_date ? calendarDateKey(row.due_date) : "";
    if (due !== "" && due < today) overdueCount += 1;
  }

  return {
    recent: recentRows.map((inv) => ({
      ...inv,
      ...(recentBalances.get(inv.id) ?? {
        amountPaid: 0,
        amountCredited: 0,
        openBalance: 0,
        openBalanceBase: 0,
      }),
    })),
    totalCount: Number(totals.rows[0]?.total ?? 0),
    draftCount: Number(totals.rows[0]?.drafts ?? 0),
    openCount,
    overdueCount,
    needsYouOverdueCount,
  };
}

/** True when the company has at least one journal entry of any status. */
export async function companyHasJournalEntry(companyId: string): Promise<boolean> {
  const { rows } = await pool.query(
    `SELECT EXISTS (SELECT 1 FROM journal_entries WHERE company_id = $1) AS found`,
    [companyId]
  );
  return rows[0]?.found === true;
}
