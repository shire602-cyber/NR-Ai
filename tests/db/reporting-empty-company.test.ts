/**
 * T-508: every core report works on a brand-new company (default chart of accounts, zero
 * journal entries) and an unposted draft invoice never moves a figure.
 */
import { describe, expect, it } from "vitest";
import { ledgerTotals, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function freshCompany(name: string): Promise<Tenant> {
  return h.createTenant({ name });
}

async function get(t: Tenant, path: string) {
  const r = await t.as.get(`/api/companies/${t.company.id}/${path}`);
  expect(r.status, `${path}: ${r.text.slice(0, 300)}`).toBe(200);
  return r.body;
}

/** Fetches every core report and asserts the empty-company invariants. */
async function expectAllReportsEmpty(t: Tenant, invoiceCount = 0) {
  const [pl, bs, tb, cf, ar, ap, stats, trends, breakdown] = await Promise.all([
    get(t, "reports/profit-loss"),
    get(t, "reports/balance-sheet"),
    get(t, "reports/trial-balance"),
    get(t, "reports/cash-flow"),
    get(t, "reports/aged-receivables"),
    get(t, "reports/aged-payables"),
    get(t, "dashboard/stats"),
    get(t, "dashboard/monthly-trends"),
    get(t, "dashboard/expense-breakdown"),
  ]);

  // Profit and loss.
  expect(pl.reportCurrency).toBe("AED");
  for (const k of ["revenue", "costOfSales", "grossProfit", "totalIncome", "totalExpenses"]) {
    expect(pl[k], `P&L ${k}`).toBe(0);
  }
  expect(pl.netProfit).toBe(0);

  // Balance sheet: assets = liabilities + equity, all zero.
  expect(bs.reportCurrency).toBe("AED");
  expect(bs.totalAssets).toBe(0);
  expect(bs.totalLiabilities).toBe(0);
  expect(bs.totalEquity).toBe(0);
  expect(bs.totalAssets).toBe(bs.totalLiabilities + bs.totalEquity);
  expect(bs.isBalanced).toBe(true);
  expect(bs.difference).toBe(0);

  // Trial balance: default chart is listed, nothing posted, debits = credits.
  expect(tb.reportCurrency).toBe("AED");
  expect(tb.rows.length).toBeGreaterThan(0);
  for (const row of tb.rows) {
    expect(row.totalDebit, row.accountCode).toBe(0);
    expect(row.totalCredit, row.accountCode).toBe(0);
  }
  expect(tb.totals.sumDebits).toBe(0);
  expect(tb.totals.sumCredits).toBe(0);
  expect(tb.totals.sumDebits).toBe(tb.totals.sumCredits);
  expect(tb.totals.sumDebitBalances).toBe(tb.totals.sumCreditBalances);

  // Cash flow.
  expect(cf.reportCurrency).toBe("AED");
  expect(cf.openingCash).toBe(0);
  expect(cf.closingCash).toBe(0);
  expect(cf.netCashChange).toBe(0);
  expect(cf.operating.total).toBe(0);
  expect(cf.investing.total).toBe(0);
  expect(cf.financing.total).toBe(0);
  expect(cf.cashProof.isBalanced).toBe(true);

  // A/R and A/P aging.
  for (const aging of [ar, ap]) {
    expect(aging.reportCurrency).toBe("AED");
    expect(aging.rows).toEqual([]);
    expect(aging.documents).toEqual([]);
    expect(aging.totals.total).toBe(0);
    expect(aging.netTotal).toBe(0);
    expect(aging.reconciliation.glBalance).toBe(0);
    expect(aging.reconciliation.isReconciled).toBe(true);
  }

  // Dashboard.
  expect(stats.reportCurrency).toBe("AED");
  for (const k of ["revenue", "otherIncome", "expenses", "netProfit", "outstanding"]) {
    expect(stats[k], `stats ${k}`).toBe(0);
  }
  expect(stats.outstandingPayables).toBe(0);
  // totalInvoices is a document count (drafts included), not a money figure.
  expect(stats.totalInvoices).toBe(invoiceCount);
  expect(stats.cashPosition).toBe(0);
  expect(stats.current.revenue).toBe(0);
  expect(Array.isArray(trends)).toBe(true);
  expect(trends.length).toBeGreaterThan(0);
  for (const m of trends) {
    expect(m.revenue, m.key).toBe(0);
    expect(m.expenses, m.key).toBe(0);
    expect(m.netProfit, m.key).toBe(0);
  }
  expect(breakdown).toEqual([]);
}

describe("T-508 empty-company reports", () => {
  it("T-508: every core report returns 200 with zero totals on a company with no entries", async () => {
    const t = await freshCompany("T508 empty");
    const accounts = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM accounts WHERE company_id = $1`,
      [t.company.id]
    );
    expect(Number(accounts[0].n)).toBeGreaterThan(0);
    expect(await ledgerTotals(t.company.id)).toEqual({ debit: 0, credit: 0 });
    await expectAllReportsEmpty(t);
  });

  it("T-508: an unposted draft invoice does not appear in any report figure", async () => {
    const t = await freshCompany("T508 draft");
    const today = new Date().toISOString().slice(0, 10);
    const created = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
      customerName: "Draft Co",
      placeOfSupplyEmirate: "dubai",
      date: today,
      dueDate: today,
      lines: [{ description: "Consulting", quantity: 1, unitPrice: 5000, vatRate: 5 }],
    });
    expect(created.status, created.text).toBe(200);
    const rows = await h.sql<{ status: string }>(`SELECT status FROM invoices WHERE id = $1`, [
      created.body.id,
    ]);
    expect(rows[0].status).toBe("draft");
    const entries = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1`,
      [t.company.id]
    );
    expect(Number(entries[0].n)).toBe(0);

    await expectAllReportsEmpty(t, 1);
  });
});
