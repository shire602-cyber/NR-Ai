/**
 * T-365: /reports/balance-summaries must agree with aged receivables / payables. Both use the
 * settlement rule, so per-document AED amounts are rounded to fils the same way, and the overdue
 * test uses the aging due day: the Dubai due day, else the Dubai document day + 30 (a NULL due
 * date still ages). Totals and overdue (= every non-current bucket) therefore tie exactly.
 */
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, useHarness } from "./harness";

const h = useHarness();

// 10:00 in Dubai on 1 April 2026.
const NOW = "2026-04-01T06:00:00.000Z";

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

// [number, currency, rate, total, date, due]: a NULL due date, foreign currencies whose
// unrounded AED amounts are not whole fils, and one document not yet due.
const DOCS: Array<[string, string, string, string, string, string | null]> = [
  ["D1", "AED", "1", "1000", "2026-01-01T00:00:00Z", null], // due 31 Jan: 31-60 bucket
  ["D2", "USD", "3.6725", "333.33", "2026-02-01T00:00:00Z", "2026-03-15T00:00:00Z"],
  ["D3", "EUR", "3.987149", "100.01", "2026-03-01T00:00:00Z", "2026-04-20T00:00:00Z"],
  ["D4", "USD", "3.6731", "0.07", "2026-03-10T00:00:00Z", "2026-03-31T20:00:00Z"], // due today
  ["D6", "AED", "1", "500", "2026-03-12T00:00:00Z", null], // bill: due = bill date, 20 days late
  ["D5", "USD", "3.6731", "0.07", "2025-10-01T00:00:00Z", null], // 90+ days
];

const sum = (rows: any[], k: string) => rows.reduce((a, r) => a + Number(r[k]), 0);

describe("T-365: balance summaries tie to aging", () => {
  it("receivables: open and overdue AED equal the aged receivables totals", async () => {
    restore = freezeTime(NOW);
    const t = await h.createTenant({ name: "BsParityAr" });
    const c = t.company.id;
    for (const [n, cur, rate, total, date, due] of DOCS) {
      await h.sql(
        `INSERT INTO invoices (company_id, number, customer_name, date, due_date, currency,
                               exchange_rate, subtotal, vat_amount, total, status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $8, 'sent')`,
        [c, n, `Customer ${cur}`, date, due, cur, rate, total]
      );
    }
    const aging = await t.as.get(`/api/companies/${c}/reports/aged-receivables`);
    const res = await t.as.get(`/api/companies/${c}/reports/balance-summaries`);
    expect(aging.status, aging.text).toBe(200);
    expect(res.status, res.text).toBe(200);
    const rows = res.body.customers as any[];
    const totals = aging.body.totals;
    expect(totals.total).toBeGreaterThan(0);
    expect(sum(rows, "openBalanceAed")).toBeCloseTo(totals.total, 2);
    expect(sum(rows, "overdueBalanceAed")).toBeCloseTo(totals.total - totals.current, 2);
    // The NULL-due invoice dated 1 January is overdue (it was reported as 0 before).
    expect(totals.current).toBeGreaterThan(0);
    expect(sum(rows, "overdueBalanceAed")).toBeGreaterThan(1000);
  });

  it("payables: open and overdue AED equal the aged payables totals", async () => {
    restore = freezeTime(NOW);
    const t = await h.createTenant({ name: "BsParityAp" });
    const c = t.company.id;
    for (const [n, cur, rate, total, date, due] of DOCS) {
      await h.sql(
        `INSERT INTO vendor_bills (company_id, vendor_name, bill_number, bill_date, due_date,
                                   currency, exchange_rate, subtotal, vat_amount, total_amount,
                                   status)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 0, $8, 'approved')`,
        [c, `Vendor ${cur}`, n, date, due, cur, rate, total]
      );
    }
    const aging = await t.as.get(`/api/companies/${c}/reports/aged-payables`);
    const res = await t.as.get(`/api/companies/${c}/reports/balance-summaries`);
    expect(aging.status, aging.text).toBe(200);
    expect(res.status, res.text).toBe(200);
    const rows = res.body.vendors as any[];
    const totals = aging.body.totals;
    expect(totals.total).toBeGreaterThan(0);
    expect(sum(rows, "openBalanceAed")).toBeCloseTo(totals.total, 2);
    expect(sum(rows, "overdueBalanceAed")).toBeCloseTo(totals.total - totals.current, 2);
    expect(sum(rows, "overdueBalanceAed")).toBeGreaterThan(1000);
  });
});
