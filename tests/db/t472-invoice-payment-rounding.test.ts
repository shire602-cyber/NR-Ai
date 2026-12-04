/**
 * T-472: the invoice payment's base cash leg rounds half-up in exact decimal, like bills (mulRate)
 * and settlement (numeric ROUND). USD 86.00 x 3.6725 = 315.835 posted 315.83 in float (round2)
 * while settlement and bank matching compute 315.84. The bank-match guard mirrors the posting.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { mulRate } from "../../shared/money";
import { receivableOpenSql } from "../../server/reporting/settlement";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));

async function setRate(t: Tenant, rate: number) {
  const r = await t.as.post(`${base(t)}/exchange-rates`, {
    fromCurrency: "USD",
    toCurrency: "AED",
    rate,
    effectiveDate: daysAgo(60),
  });
  expect(r.status, r.text).toBe(201);
}

/** A sent USD invoice of `price` with no VAT, booked at 3.6725. */
async function sentInvoice(t: Tenant, price: number) {
  const inv = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Globex",
    date: daysAgo(30),
    currency: "USD",
    exchangeRate: 3.6725,
    lines: [
      {
        description: "Work",
        quantity: 1,
        unitPrice: price,
        vatRate: 0,
        vatSupplyType: "zero_rated",
      },
    ],
  });
  expect(inv.status, inv.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return inv.body.id as string;
}

async function bankLine(t: Tenant, amount: string) {
  const ba = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "AED current",
    bankName: "FAB",
    currency: "AED",
  });
  expect(ba.status, ba.text).toBe(201);
  const desc = `LINE AED ${amount}`;
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: ba.body.id,
    csvContent: `Date,Description,Debit,Credit\n${daysAgo(2)},${desc},,${amount}`,
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const list = await t.as.get(
    `${base(t)}/bank-statements/transactions?bankAccountId=${ba.body.id}`
  );
  const line = (list.body as Array<{ id: string; description: string }>).find(
    (l) => l.description === desc
  );
  if (!line) throw new Error("line not imported");
  return { line, glAccountId: ba.body.glAccountId as string };
}

/** Per-account sums in fils over the payment journals of one invoice. */
async function paymentLegs(invoiceId: string, glAccountId: string) {
  const rows = await h.sql<{ account_id: string; code: string; d: string; c: string }>(
    `SELECT a.id AS account_id, a.code, SUM(ROUND(jl.debit * 100))::text AS d,
            SUM(ROUND(jl.credit * 100))::text AS c
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.source = 'payment' AND je.source_id = $1 AND je.status = 'posted'
      GROUP BY a.id, a.code`,
    [invoiceId]
  );
  const debit = rows.reduce((s, r) => s + Number(r.d), 0);
  const credit = rows.reduce((s, r) => s + Number(r.c), 0);
  const bank = rows.find((r) => r.account_id === glAccountId);
  const ar = rows.find((r) => r.code === "1040");
  const others = rows.filter((r) => r !== bank && r !== ar);
  return {
    debit,
    credit,
    bankDebit: Number(bank?.d ?? 0),
    arCredit: Number(ar?.c ?? 0),
    otherCredit: others.reduce((s, r) => s + Number(r.c), 0),
    otherDebit: others.reduce((s, r) => s + Number(r.d), 0),
  };
}

describe("T-472 invoice payment base cash leg rounds half-up", () => {
  it("posts 315.84 for USD 86.00 at 3.6725, balanced, A/R tying to the cash leg", async () => {
    const t = await h.createTenant({ name: "T472Half" });
    await setRate(t, 3.6725);
    const invoiceId = await sentInvoice(t, 86);
    const { line, glAccountId } = await bankLine(t, "315.84");
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "invoice",
      matchedId: invoiceId,
      amount: 86,
      exchangeRate: 3.6725,
    });
    expect(r.status, r.text).toBe(201);
    const legs = await paymentLegs(invoiceId, glAccountId);
    expect(legs.bankDebit).toBe(31584);
    expect(legs.debit).toBe(legs.credit);
    // Same rate on both sides: A/R clears exactly the cash leg, no FX line.
    expect(legs.arCredit).toBe(31584);
    expect(legs.otherCredit + legs.otherDebit).toBe(0);
    const [inv] = await h.sql<{ status: string }>(`SELECT status FROM invoices WHERE id = $1`, [
      invoiceId,
    ]);
    expect(inv.status).toBe("paid");
  });

  it("a payment-day rate posts exact half-up cash and the FX line ties the journal", async () => {
    const t = await h.createTenant({ name: "T472Fx" });
    await setRate(t, 3.6725);
    const invoiceId = await sentInvoice(t, 86);
    // 86 x 3.675 = 316.05; A/R clears 315.84 at 3.6725; the gain is 0.21.
    const { line, glAccountId } = await bankLine(t, "316.05");
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "invoice",
      matchedId: invoiceId,
      amount: 86,
      exchangeRate: 3.675,
    });
    expect(r.status, r.text).toBe(201);
    const legs = await paymentLegs(invoiceId, glAccountId);
    expect(legs.bankDebit).toBe(31605);
    expect(legs.arCredit).toBe(31584);
    expect(legs.otherCredit).toBe(21);
    expect(legs.debit).toBe(legs.credit);
  });

  it("refuses the old float figure 315.83 (no tolerance)", async () => {
    const t = await h.createTenant({ name: "T472Old" });
    await setRate(t, 3.6725);
    const invoiceId = await sentInvoice(t, 86);
    const { line } = await bankLine(t, "315.83");
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "invoice",
      matchedId: invoiceId,
      amount: 86,
      exchangeRate: 3.6725,
    });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("BANK_MATCH_AMOUNT_MISMATCH");
  });

  it("a non-half case is unchanged (USD 1,000 x 3.6725 = 3,672.50)", async () => {
    const t = await h.createTenant({ name: "T472Plain" });
    await setRate(t, 3.6725);
    const invoiceId = await sentInvoice(t, 1000);
    const { line, glAccountId } = await bankLine(t, "3672.50");
    const r = await t.as.post(`${base(t)}/bank-statements/${line.id}/match`, {
      matchedType: "invoice",
      matchedId: invoiceId,
      amount: 1000,
      exchangeRate: 3.6725,
    });
    expect(r.status, r.text).toBe(201);
    const legs = await paymentLegs(invoiceId, glAccountId);
    expect(legs.bankDebit).toBe(367250);
    expect(legs.arCredit).toBe(367250);
    expect(legs.debit).toBe(legs.credit);
  });

  async function payInvoice(
    t: Tenant,
    invoiceId: string,
    amount: number,
    exchangeRate: number,
    allowCredit = false
  ) {
    const bank = await accountByCode(t, "1020");
    const r = await t.as.post(`${base(t)}/invoices/${invoiceId}/payments`, {
      date: daysAgo(1),
      amount,
      exchangeRate,
      paymentAccountId: bank.id,
      allowCredit,
    });
    expect(r.status, r.text).toBe(201);
  }

  it("USD 86.00 paid 40.00 then 46.00 at the same rate settles to 0 open and 0 net A/R", async () => {
    const t = await h.createTenant({ name: "T472Parts" });
    await setRate(t, 3.6725);
    const invoiceId = await sentInvoice(t, 86);
    await payInvoice(t, invoiceId, 40, 3.6725);
    await payInvoice(t, invoiceId, 46, 3.6725);
    const [open] = await h.sql<{ open: string }>(
      `SELECT ${receivableOpenSql("i")}::text AS open FROM invoices i WHERE i.id = $1`,
      [invoiceId]
    );
    expect(Number(open.open)).toBe(0);
    const [ar] = await h.sql<{ net: string }>(
      `SELECT COALESCE(SUM(ROUND(jl.debit * 100) - ROUND(jl.credit * 100)), 0)::text AS net
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE a.code = '1040' AND je.status = 'posted' AND je.company_id = $2
          AND je.source IN ('invoice', 'payment') AND je.source_id = $1`,
      [invoiceId, t.company.id]
    );
    expect(Number(ar.net)).toBe(0);
    const [inv] = await h.sql<{ status: string }>(`SELECT status FROM invoices WHERE id = $1`, [
      invoiceId,
    ]);
    expect(inv.status).toBe("paid");
  });

  it("an overpayment at a different payment-day rate posts 2055 at mulRate(credit, payRate)", async () => {
    const t = await h.createTenant({ name: "T472Credit" });
    await setRate(t, 3.6725);
    const invoiceId = await sentInvoice(t, 86);
    const payRate = 3.7;
    await payInvoice(t, invoiceId, 100, payRate, true);
    const rows = await h.sql<{ code: string; d: string; c: string }>(
      `SELECT a.code, SUM(ROUND(jl.debit * 100))::text AS d, SUM(ROUND(jl.credit * 100))::text AS c
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.source = 'payment' AND je.source_id = $1 AND je.status = 'posted'
        GROUP BY a.code`,
      [invoiceId]
    );
    const credit2055 = Number(rows.find((r) => r.code === "2055")?.c ?? 0);
    expect(credit2055).toBe(mulRate(1400, payRate));
    const debit = rows.reduce((s, r) => s + Number(r.d), 0);
    const credit = rows.reduce((s, r) => s + Number(r.c), 0);
    expect(debit).toBe(credit);
  });
});
