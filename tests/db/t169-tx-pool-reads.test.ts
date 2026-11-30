/**
 * T-169: pool reads inside withLedgerTx. With DB_POOL_MAX=1 (set before the harness imports
 * server/db.ts) a read that leaves the ledger transaction waits ~10s on the connection the
 * transaction holds and the request returns 500. On Postgres with a larger pool the same code
 * silently takes a second connection, so only a one-connection pool catches the class.
 * Covers bill revise, expense-claim create and a foreign-currency expense-claim mark-paid.
 */
process.env.DB_POOL_MAX = "1";

import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));

describe("T-169 reads stay on the ledger transaction", () => {
  it("bill revise reverses and reposts", async () => {
    const t = await h.createTenant();
    const b = await t.as.post(`/api/companies/${t.company.id}/bills`, {
      vendor_name: "Acme Hosting LLC",
      vendor_trn: "100000000000003",
      bill_number: "B-T169",
      bill_date: "2026-01-15",
      due_date: "2026-02-14",
      line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 5 }],
    });
    expect(b.status, b.text).toBe(200);
    const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
    expect(a.status, a.text).toBe(200);
    const rev = await t.as.post(`/api/bills/${b.body.id}/revise`, {
      reason: "Vendor corrected the invoice",
      line_items: [{ description: "Hosting", quantity: 1, unit_price: 5000, vat_rate: 5 }],
    });
    expect(rev.status, rev.text).toBe(200);
    expect(rev.body.total_amount).toBe("5250.00");
  });

  it("expense-claim create, and a USD claim marked paid from a USD bank account", async () => {
    const t = await h.createTenant();
    const gl = await h.sql<{ id: string }>(
      `INSERT INTO accounts (company_id, code, name_en, type, sub_type, is_active)
       VALUES ($1, '1025', 'USD Current Account', 'asset', 'bank', true) RETURNING id`,
      [t.company.id]
    );
    await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
       VALUES ($1, 'USD Current', 'FAB', 'USD', $2)`,
      [t.company.id, gl[0].id]
    );
    for (const [rate, day] of [
      [3.65, 30],
      [3.7, 5],
    ] as const) {
      const r = await t.as.post(`/api/companies/${t.company.id}/exchange-rates`, {
        fromCurrency: "USD",
        toCurrency: "AED",
        rate,
        effectiveDate: daysAgo(day),
      });
      expect(r.status, r.text).toBe(201);
    }
    const c = await t.as.post(`/api/companies/${t.company.id}/expense-claims`, {
      title: "Trip",
      items: [
        {
          expense_date: daysAgo(25),
          category: "Travel",
          description: "Hotel",
          amount: 100,
          vat_amount: 0,
          currency: "USD",
          has_tax_invoice: false,
        },
      ],
    });
    expect(c.status, c.text).toBe(200);
    expect((await t.as.post(`/api/expense-claims/${c.body.id}/submit`, {})).status).toBe(200);
    const ap = await t.as.post(`/api/expense-claims/${c.body.id}/approve`, {});
    expect(ap.status, ap.text).toBe(200);
    const paid = await t.as.post(`/api/expense-claims/${c.body.id}/mark-paid`, {
      payment_account_id: gl[0].id,
      payment_date: daysAgo(5),
    });
    expect(paid.status, paid.text).toBe(200);
    expect(paid.body.journal_entry_id).toBeTruthy();
  });
});
