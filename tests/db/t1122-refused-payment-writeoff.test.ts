/**
 * T-1122: a refused payment on a written-off invoice changes nothing. Recording a payment that
 * needs the write-off reinstated used to commit the reinstatement before the payment's own checks
 * ran, so a refused request (overpayment, bad bank account, missing bank rate) left a reversal
 * journal, a negative settlement row and a reopened invoice behind.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function setup(name: string) {
  const t = await h.createTenant({ name, planId: "professional" });
  const c = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
    name: "Acme LLC",
    email: "ap@acme.example",
  });
  expect(c.status, c.text).toBeLessThan(300);
  const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    contactId: c.body.id,
    placeOfSupplyEmirate: "dubai",
    date: "2026-01-05",
    lines: [
      {
        description: "Work",
        quantity: 1,
        unitPrice: 1000,
        vatRate: 5,
        vatSupplyType: "standard_rated",
      },
    ],
  });
  expect(inv.status, inv.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  const w = await t.as.post(`/api/companies/${t.company.id}/invoices/${inv.body.id}/write-off`, {
    date: "2026-02-10",
    reason: "Insolvency",
  });
  expect(w.status, w.text).toBe(201);
  return { t, invoiceId: inv.body.id as string };
}

/** Everything a refused request must leave alone. */
async function books(t: Tenant, invoiceId: string) {
  const rows = (text: string) => h.sql<Record<string, unknown>>(text, [t.company.id, invoiceId]);
  const [je] = await rows(
    `SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1 AND $2::text IS NOT NULL`
  );
  const lines = await rows(
    `SELECT a.code, SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100))::text AS net
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND $2::text IS NOT NULL AND je.status = 'posted'
      GROUP BY a.code ORDER BY a.code`
  );
  const pays = await rows(
    `SELECT method, amount::text FROM invoice_payments WHERE company_id = $1 AND invoice_id = $2 ORDER BY created_at`
  );
  const [inv] = await rows(`SELECT status FROM invoices WHERE company_id = $1 AND id = $2`);
  const relief = await rows(
    `SELECT status FROM bad_debt_relief_claims WHERE company_id = $1 AND invoice_id = $2`
  );
  const aging = await t.as.get(
    `/api/companies/${t.company.id}/reports/aged-receivables?asOf=2026-06-01`
  );
  expect(aging.status, aging.text).toBe(200);
  return { je, lines, pays, inv, relief, aging: JSON.stringify(aging.body.totals) };
}

describe("T-1122 refused payment leaves a written-off invoice untouched", () => {
  it("overpayment is refused and nothing is reinstated", async () => {
    const { t, invoiceId } = await setup("T1122-over");
    const bank = await accountByCode(t, "1020");
    const before = await books(t, invoiceId);
    const r = await t.as.post(`/api/companies/${t.company.id}/invoices/${invoiceId}/payments`, {
      amount: 5000,
      date: "2026-03-15",
      paymentAccountId: bank.id,
    });
    expect(r.status, r.text).toBe(422);
    expect(await books(t, invoiceId)).toEqual(before);
  });

  it("a non-cash payment account is refused and nothing is reinstated", async () => {
    const { t, invoiceId } = await setup("T1122-acct");
    const revenue = await accountByCode(t, "4010");
    const before = await books(t, invoiceId);
    const r = await t.as.post(`/api/companies/${t.company.id}/invoices/${invoiceId}/payments`, {
      amount: 1050,
      date: "2026-03-15",
      paymentAccountId: revenue.id,
    });
    expect(r.status, r.text).toBeGreaterThanOrEqual(400);
    expect(await books(t, invoiceId)).toEqual(before);
  });

  it("a foreign bank account with no rate on file is refused and nothing is reinstated", async () => {
    const { t, invoiceId } = await setup("T1122-fx");
    const bank = await accountByCode(t, "1020");
    await h.sql(`UPDATE bank_accounts SET currency = 'CLP' WHERE company_id = $1`, [t.company.id]);
    await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
       VALUES ($1, 'CLP acct', 'Bank', 'CLP', $2) ON CONFLICT DO NOTHING`,
      [t.company.id, bank.id]
    );
    const before = await books(t, invoiceId);
    const r = await t.as.post(`/api/companies/${t.company.id}/invoices/${invoiceId}/payments`, {
      amount: 1050,
      date: "2026-03-15",
      paymentAccountId: bank.id,
    });
    expect(r.status, r.text).toBe(422);
    expect(await books(t, invoiceId)).toEqual(before);
  });

  it("a valid payment still reinstates and settles in one go", async () => {
    const { t, invoiceId } = await setup("T1122-ok");
    const bank = await accountByCode(t, "1020");
    const r = await t.as.post(`/api/companies/${t.company.id}/invoices/${invoiceId}/payments`, {
      amount: 1050,
      date: "2026-03-15",
      paymentAccountId: bank.id,
    });
    expect(r.status, r.text).toBe(201);
    expect(r.body.status).toBe("paid");
    const pays = await h.sql<{ method: string }>(
      `SELECT method FROM invoice_payments WHERE invoice_id = $1 ORDER BY created_at`,
      [invoiceId]
    );
    expect(pays.map((p) => p.method)).toEqual(["write_off", "write_off_reinstatement", "bank"]);
  });
});
