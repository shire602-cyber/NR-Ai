/**
 * T-1072 invoicing launch fixes. Each describe proves one audit claim on the real app.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const DATE = "2026-11-10";

async function bankAccount(t: Tenant) {
  const r = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "Emirates NBD",
    bankName: "Emirates NBD",
  });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; glAccountId: string };
}

async function contact(t: Tenant) {
  const r = await t.as.post(`${base(t)}/customer-contacts`, {
    name: "Gulf Retail LLC",
    email: "ap@gulfretail.example",
    paymentTerms: 30,
    emirate: "dubai",
  });
  expect(r.status, r.text).toBeLessThan(300);
  return r.body as { id: string };
}

async function issued(t: Tenant, body: Record<string, unknown>) {
  const r = await t.as.post(`${base(t)}/invoices`, {
    date: DATE,
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 0.05 }],
    ...body,
  });
  expect(r.status, r.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${r.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return r.body as { id: string; number: string; total: number };
}

async function paymentLines(t: Tenant) {
  const rows = await h.sql<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, SUM(jl.debit)::text AS debit, SUM(jl.credit)::text AS credit
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.source = 'payment' GROUP BY a.code ORDER BY a.code`,
    [t.company.id]
  );
  return rows.map((r) => `${r.code} ${r.debit}/${r.credit}`);
}

describe("T-1072 item 1: receive payment, unapplied amount", () => {
  it("never settles another invoice with money the user left unapplied", async () => {
    const t = await h.createTenant();
    const bank = await bankAccount(t);
    const c = await contact(t);
    const a = await issued(t, { contactId: c.id, date: "2026-10-01" });
    const b = await issued(t, { contactId: c.id });
    // 1050 applied to A (paid in full), 100 applied to B (open 1050), 200 left unapplied.
    const r = await t.as.post(`${base(t)}/receive-payments`, {
      contactId: c.id,
      paymentAccountId: bank.glAccountId,
      date: "2026-11-12",
      amount: 1350,
      allocations: [
        { invoiceId: a.id, amount: 1050 },
        { invoiceId: b.id, amount: 100 },
      ],
    });
    expect(r.status, r.text).toBe(201);
    // The response says 200 is customer credit, so the ledger must agree.
    expect(r.body.customerCredit).toBe("200.00");
    expect(await paymentLines(t)).toEqual([
      "1021 1350.00/0.00",
      "1040 0.00/1150.00",
      "2055 0.00/200.00",
    ]);
    // B is still open for the 950 not paid; A is paid.
    const status = await h.sql<{ status: string }>(
      `SELECT status FROM invoices WHERE company_id = $1 ORDER BY date`,
      [t.company.id]
    );
    expect(status.map((x) => x.status)).toEqual(["paid", "partial"]);
  });

  it("refuses an unapplied amount when no invoice is settled in full, posting nothing", async () => {
    const t = await h.createTenant();
    const bank = await bankAccount(t);
    const c = await contact(t);
    const a = await issued(t, { contactId: c.id });
    const r = await t.as.post(`${base(t)}/receive-payments`, {
      contactId: c.id,
      paymentAccountId: bank.glAccountId,
      date: "2026-11-12",
      amount: 500,
      allocations: [{ invoiceId: a.id, amount: 100 }],
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("CREDIT_NEEDS_SETTLED_INVOICE");
    expect(await paymentLines(t)).toEqual([]);
  });
});
