/**
 * T-375: a bank-to-bank transfer involving a foreign-currency bank account posts each side in its
 * own bank currency (foreign amount + currency + rate on the foreign line), converts at the
 * tenant-scoped rate, and books any base difference to realised FX gain/loss. assertCashSideEntry
 * validates the FOREIGN net on a foreign bank's GL account.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));

async function setRate(t: Tenant, from: string, rate: number, daysBack = 60) {
  const r = await t.as.post(`${base(t)}/exchange-rates`, {
    fromCurrency: from,
    toCurrency: "AED",
    rate,
    effectiveDate: daysAgo(daysBack),
  });
  expect(r.status, r.text).toBe(201);
}

async function bankAccount(t: Tenant, currency: string) {
  const ba = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: `${currency} account`,
    bankName: "FAB",
    currency,
  });
  expect(ba.status, ba.text).toBe(201);
  return { id: ba.body.id as string, glAccountId: ba.body.glAccountId as string };
}

async function line(
  t: Tenant,
  bankId: string,
  desc: string,
  amount: string,
  inflow: boolean,
  daysBack = 2
) {
  const d = daysAgo(daysBack);
  const row = inflow ? `${d},${desc},,${amount}` : `${d},${desc},${amount},`;
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: bankId,
    csvContent: `Date,Description,Debit,Credit\n${row}`,
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const list = await t.as.get(`${base(t)}/bank-statements/transactions?bankAccountId=${bankId}`);
  const found = (list.body as Array<{ id: string; description: string }>).find(
    (l) => l.description === desc
  );
  if (!found) throw new Error("line not imported");
  return found.id;
}

interface Row {
  code: string;
  debit: string;
  credit: string;
  foreign_currency: string | null;
  fdebit: string;
  fcredit: string;
  rate: string | null;
}

/** Lines of the bank_transfer entry, in fils, ordered by account code then side. */
async function transferLines(t: Tenant): Promise<Row[]> {
  return h.sql<Row>(
    `SELECT a.code, ROUND(jl.debit * 100)::text AS debit, ROUND(jl.credit * 100)::text AS credit,
            jl.foreign_currency, ROUND(jl.foreign_debit * 100)::text AS fdebit,
            ROUND(jl.foreign_credit * 100)::text AS fcredit, jl.exchange_rate::text AS rate
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.source = 'bank_transfer'
      ORDER BY a.code, jl.debit DESC`,
    [t.company.id]
  );
}

async function balanced(t: Tenant) {
  const [r] = await h.sql<{ d: string; c: string }>(
    `SELECT ROUND(SUM(jl.debit) * 100)::text AS d, ROUND(SUM(jl.credit) * 100)::text AS c
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1`,
    [t.company.id]
  );
  expect(r.d).toBe(r.c);
}

const num = (s: string | null) => Number(s ?? 0);

describe("T-375 foreign-currency bank transfers", () => {
  it("base -> foreign: the USD side carries the foreign tag and no FX line is booked", async () => {
    const t = await h.createTenant({ name: "T375BaseToForeign" });
    await setRate(t, "USD", 3.6725);
    const aed = await bankAccount(t, "AED");
    const usd = await bankAccount(t, "USD");
    const out = await line(t, aed.id, "TO USD", "3672.50", false);
    const inn = await line(t, usd.id, "FROM AED", "1000.00", true);
    const r = await t.as.post(`${base(t)}/bank-statements/${out}/match`, {
      matchedType: "transfer",
      matchedId: usd.id,
      counterpartTransactionId: inn,
    });
    expect(r.status, r.text).toBe(201);
    const rows = await transferLines(t);
    expect(rows).toHaveLength(2);
    const usdRow = rows.find((x) => x.foreign_currency === "USD")!;
    expect(num(usdRow.debit)).toBe(367250);
    expect(num(usdRow.fdebit)).toBe(100000);
    expect(Number(usdRow.rate)).toBeCloseTo(3.6725, 6);
    const aedRow = rows.find((x) => x.foreign_currency === null)!;
    expect(num(aedRow.credit)).toBe(367250);
    await balanced(t);
  });

  it("foreign -> base without a counterpart converts at the rate", async () => {
    const t = await h.createTenant({ name: "T375ForeignToBase" });
    await setRate(t, "USD", 3.6725);
    const aed = await bankAccount(t, "AED");
    const usd = await bankAccount(t, "USD");
    const out = await line(t, usd.id, "TO AED", "1000.00", false);
    const r = await t.as.post(`${base(t)}/bank-statements/${out}/match`, {
      matchedType: "transfer",
      matchedId: aed.id,
      otherAmount: 3672.5,
    });
    expect(r.status, r.text).toBe(201);
    const rows = await transferLines(t);
    const usdRow = rows.find((x) => x.foreign_currency === "USD")!;
    expect(num(usdRow.credit)).toBe(367250);
    expect(num(usdRow.fcredit)).toBe(100000);
    const aedRow = rows.find((x) => x.foreign_currency === null)!;
    expect(num(aedRow.debit)).toBe(367250);
    expect(rows).toHaveLength(2);
    await balanced(t);
  });

  it("foreign -> foreign (same currency) tags both sides and books no FX", async () => {
    const t = await h.createTenant({ name: "T375SameCcy" });
    await setRate(t, "USD", 3.6725);
    const a = await bankAccount(t, "USD");
    const b = await bankAccount(t, "USD");
    const out = await line(t, a.id, "USD OUT", "500.00", false);
    const inn = await line(t, b.id, "USD IN", "500.00", true);
    const r = await t.as.post(`${base(t)}/bank-statements/${out}/match`, {
      matchedType: "transfer",
      matchedId: b.id,
      counterpartTransactionId: inn,
    });
    expect(r.status, r.text).toBe(201);
    const rows = await transferLines(t);
    expect(rows).toHaveLength(2);
    expect(rows.every((x) => x.foreign_currency === "USD")).toBe(true);
    const cr = rows.find((x) => num(x.credit) > 0)!;
    const dr = rows.find((x) => num(x.debit) > 0)!;
    expect(num(cr.credit)).toBe(183625);
    expect(num(cr.fcredit)).toBe(50000);
    expect(num(dr.debit)).toBe(183625);
    expect(num(dr.fdebit)).toBe(50000);
    await balanced(t);
  });

  it("foreign -> foreign (different currencies) books the base difference to realised FX", async () => {
    const t = await h.createTenant({ name: "T375CrossCcy" });
    await setRate(t, "USD", 3.6725);
    await setRate(t, "EUR", 4.0);
    const usd = await bankAccount(t, "USD");
    const eur = await bankAccount(t, "EUR");
    const out = await line(t, usd.id, "USD TO EUR", "1000.00", false);
    const inn = await line(t, eur.id, "EUR FROM USD", "900.00", true);
    const r = await t.as.post(`${base(t)}/bank-statements/${out}/match`, {
      matchedType: "transfer",
      matchedId: eur.id,
      counterpartTransactionId: inn,
    });
    expect(r.status, r.text).toBe(201);
    const rows = await transferLines(t);
    const usdRow = rows.find((x) => x.foreign_currency === "USD")!;
    const eurRow = rows.find((x) => x.foreign_currency === "EUR")!;
    expect(num(usdRow.credit)).toBe(367250);
    expect(num(usdRow.fcredit)).toBe(100000);
    expect(num(eurRow.debit)).toBe(360000);
    expect(num(eurRow.fdebit)).toBe(90000);
    expect(Number(eurRow.rate)).toBeCloseTo(4, 6);
    // 7,250 fils more left USD than arrived as EUR: a realised FX loss, debited.
    const loss = rows.find((x) => x.foreign_currency === null)!;
    expect(num(loss.debit)).toBe(7250);
    expect(rows).toHaveLength(3);
    await balanced(t);
  });

  it("assertCashSideEntry checks the foreign net on a foreign bank", async () => {
    const t = await h.createTenant({ name: "T375CashSide" });
    await setRate(t, "USD", 3.6725);
    const aed = await bankAccount(t, "AED");
    const usd = await bankAccount(t, "USD");
    // A manual USD 1,000 outflow entry (AED 3,672.50) against the USD bank GL account.
    const expense = await accountByCode(t, "5110");
    const je = await t.as.post(`${base(t)}/journal`, {
      date: daysAgo(3),
      description: "USD payment",
      status: "posted",
      lines: [
        { accountId: expense.id, debit: 3672.5, credit: 0 },
        {
          accountId: usd.glAccountId,
          debit: 0,
          credit: 3672.5,
          foreignCurrency: "USD",
          foreignCredit: 1000,
          exchangeRate: 3.6725,
        },
      ],
    });
    expect(je.status, je.text).toBe(200);
    // A USD line of 3,672.50 equals the BASE net but not the USD 1,000.00 foreign net.
    const wrong = await line(t, usd.id, "WRONG USD", "3672.50", false);
    const bad = await t.as.post(`${base(t)}/bank-statements/${wrong}/match`, {
      matchedType: "journal",
      matchedId: je.body.id,
    });
    expect(bad.status, bad.text).toBe(422);
    expect(bad.body.code).toBe("JOURNAL_NOT_CASH_SIDE");
    const right = await line(t, usd.id, "RIGHT USD", "1000.00", false);
    const ok = await t.as.post(`${base(t)}/bank-statements/${right}/match`, {
      matchedType: "journal",
      matchedId: je.body.id,
    });
    expect(ok.status, ok.text).toBe(201);
    void aed;
    await balanced(t);
  });

  it("refuses a cross-currency transfer with no counterpart and no otherAmount", async () => {
    const t = await h.createTenant({ name: "T375NoCounterpart" });
    await setRate(t, "USD", 3.6725);
    const aed = await bankAccount(t, "AED");
    const usd = await bankAccount(t, "USD");
    const out = await line(t, usd.id, "NO CP", "1000.00", false);
    const r = await t.as.post(`${base(t)}/bank-statements/${out}/match`, {
      matchedType: "transfer",
      matchedId: aed.id,
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("TRANSFER_COUNTERPART_REQUIRED");
    expect(await transferLines(t)).toHaveLength(0);
  });

  it("refuses an implied rate far from the book rate", async () => {
    const t = await h.createTenant({ name: "T375Bound" });
    await setRate(t, "USD", 3.6725);
    const aed = await bankAccount(t, "AED");
    const usd = await bankAccount(t, "USD");
    const out = await line(t, aed.id, "AED OUT", "1000.00", false);
    const inn = await line(t, usd.id, "USD IN", "1000.00", true);
    const r = await t.as.post(`${base(t)}/bank-statements/${out}/match`, {
      matchedType: "transfer",
      matchedId: usd.id,
      counterpartTransactionId: inn,
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("COUNTERPART_AMOUNT_MISMATCH");
    expect(r.body.details?.bookRate ?? r.body.bookRate).toBeDefined();
    expect(await transferLines(t)).toHaveLength(0);
  });

  it("refuses an entry line on a foreign bank GL that lacks the bank-currency tag", async () => {
    const t = await h.createTenant({ name: "T375Untagged" });
    await setRate(t, "USD", 3.6725);
    const usd = await bankAccount(t, "USD");
    const expense = await accountByCode(t, "5110");
    const je = await t.as.post(`${base(t)}/journal`, {
      date: daysAgo(3),
      description: "mixed",
      status: "posted",
      lines: [
        { accountId: expense.id, debit: 4672.5, credit: 0 },
        {
          accountId: usd.glAccountId,
          debit: 0,
          credit: 3672.5,
          foreignCurrency: "USD",
          foreignCredit: 1000,
          exchangeRate: 3.6725,
        },
        { accountId: usd.glAccountId, debit: 0, credit: 1000 },
      ],
    });
    expect(je.status, je.text).toBe(200);
    const l = await line(t, usd.id, "MIXED", "1000.00", false);
    const bad = await t.as.post(`${base(t)}/bank-statements/${l}/match`, {
      matchedType: "journal",
      matchedId: je.body.id,
    });
    expect(bad.status, bad.text).toBe(422);
    expect(bad.body.code).toBe("JOURNAL_NOT_CASH_SIDE");
  });

  it("unmatching a cross-currency transfer nets bank GLs and FX to zero and reopens both lines", async () => {
    const t = await h.createTenant({ name: "T375Unmatch" });
    await setRate(t, "USD", 3.6725);
    await setRate(t, "EUR", 4.0);
    const usd = await bankAccount(t, "USD");
    const eur = await bankAccount(t, "EUR");
    const out = await line(t, usd.id, "U OUT", "1000.00", false);
    const inn = await line(t, eur.id, "E IN", "900.00", true);
    const m = await t.as.post(`${base(t)}/bank-statements/${out}/match`, {
      matchedType: "transfer",
      matchedId: eur.id,
      counterpartTransactionId: inn,
    });
    expect(m.status, m.text).toBe(201);
    for (const side of [out, inn]) {
      const u = await t.as.delete(`${base(t)}/bank-statements/${side}/match`);
      // The second side is already unmatched by the first (one match group).
      expect([200, 201, 404, 409, 422]).toContain(u.status);
      if (side === out) expect(u.status, u.text).toBeLessThan(300);
    }
    const nets = await h.sql<{ code: string; base: string; fx: string }>(
      `SELECT a.code, ROUND(SUM(jl.debit - jl.credit) * 100)::text AS base,
              ROUND(SUM(jl.foreign_debit - jl.foreign_credit) * 100)::text AS fx
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.company_id = $1 AND (a.id = ANY($2) OR a.code IN ('4090', '5140'))
        GROUP BY a.code`,
      [t.company.id, [usd.glAccountId, eur.glAccountId]]
    );
    expect(nets.length).toBeGreaterThan(0);
    for (const n of nets) {
      expect(Number(n.base), n.code).toBe(0);
      expect(Number(n.fx ?? 0), n.code).toBe(0);
    }
    const rec = await h.sql<{ is_reconciled: boolean }>(
      `SELECT is_reconciled FROM bank_transactions WHERE id = ANY($1)`,
      [[out, inn]]
    );
    expect(rec.map((r) => r.is_reconciled)).toEqual([false, false]);
  });

  it("same-currency transfer with lines on days with different book rates posts no FX line", async () => {
    const t = await h.createTenant({ name: "T375SameCcyDates" });
    await setRate(t, "USD", 3.6725);
    await setRate(t, "USD", 3.7, 10);
    const a = await bankAccount(t, "USD");
    const b = await bankAccount(t, "USD");
    const out = await line(t, a.id, "USD OUT D", "500.00", false, 20);
    const inn = await line(t, b.id, "USD IN D", "500.00", true, 5);
    const r = await t.as.post(`${base(t)}/bank-statements/${out}/match`, {
      matchedType: "transfer",
      matchedId: b.id,
      counterpartTransactionId: inn,
    });
    expect(r.status, r.text).toBe(201);
    const rows = await transferLines(t);
    expect(rows).toHaveLength(2);
    expect(rows.some((x) => x.code === "4090" || x.code === "5140")).toBe(false);
    await balanced(t);
  });
});
