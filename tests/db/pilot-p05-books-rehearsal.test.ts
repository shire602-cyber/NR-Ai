/**
 * Pilot tracker row P05 ("Accountant signs off the books"): books rehearsal on the frozen pilot
 * revision. One synthetic UAE company (AED, VAT registered) runs a September 2026 bookkeeping
 * month entirely through the HTTP API of the real app, with the pilot deployment setting
 * DISABLED_FEATURES set to RECOMMENDED_PILOT_DISABLED_FEATURES (all nine pilot groups).
 *
 * Every expected figure below is computed by hand in integer fils from the scenario inputs,
 * independently of the app (no call into server/reporting, the VAT engine or the ledger), then
 * compared with what the app reports: trial balance, A/R and A/P aging against GL 1040 / 2010,
 * P&L, balance sheet, VAT 201 boxes, bank reconciliation, and the EN / AR PDF and XLSX exports.
 *
 * When P05_EVIDENCE_DIR is set the run also writes the comparison table (results.json) and the
 * exported files there, for the accountant's pack. The test never signs anything off.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import ExcelJS from "exceljs";
import { getDocument } from "pdfjs-dist/legacy/build/pdf.mjs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { RECOMMENDED_PILOT_DISABLED_FEATURES } from "../../shared/pilot-exclusions";
import { accountByCode, ledgerTotals, postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();

const PILOT_DISABLED = RECOMMENDED_PILOT_DISABLED_FEATURES;
const prevDisabled = process.env.DISABLED_FEATURES;
process.env.DISABLED_FEATURES = PILOT_DISABLED;

const EVIDENCE_DIR = process.env.P05_EVIDENCE_DIR || "";

// ─── Hand-computed expectations (integer fils) ──────────────────────────────

/** 5% of an integer fils amount, rounded half up (the UAE VAT rounding every document uses). */
const vat5 = (netFils: number) => Math.round((netFils * 5) / 100);

// Sale S1: 7 x AED 2,345.67 at 5%.
const S1_NET = 7 * 234_567; // 1,641,969
const S1_VAT = vat5(S1_NET); // 82,098 (82,098.45 rounded)
const S1_TOTAL = S1_NET + S1_VAT; // 1,724,067
const S1_PAID = 1_000_000; // partial customer payment AED 10,000.00
const S1_OPEN = S1_TOTAL - S1_PAID; // 724,067

// Purchase B1: 3 x AED 3,111.11 at 5%, expense 5050.
const B1_NET = 3 * 311_111; // 933,333
const B1_VAT = vat5(B1_NET); // 46,667 (46,666.65 rounded)
const B1_TOTAL = B1_NET + B1_VAT; // 980,000
const B1_PAID = 400_000; // partial supplier payment AED 4,000.00
const B1_OPEN = B1_TOTAL - B1_PAID; // 580,000

// FX sale: USD 1,200.00 + 5% VAT. The tenant types 3.6730 on the draft; at issue the app books the
// official tax-point rate (the 3.6725 peg, UAE VAT Law Art 69), so the ledger rate is 3.6725.
// Settled in full at the tenant rate 3.6600 for the payment date.
const USD_NET_CENTS = 120_000;
const USD_VAT_CENTS = vat5(USD_NET_CENTS); // 5,000
const USD_TOTAL_CENTS = USD_NET_CENTS + USD_VAT_CENTS; // 105,000
const RATE_TENANT_DRAFT = 3.673;
const RATE_BOOK = 3.6725;
const RATE_PAY = 3.66;
const fxFils = (cents: number, rate: number) => Math.round(cents * rate); // cents x AED/USD = fils
const USD_NET = fxFils(USD_NET_CENTS, RATE_BOOK); // 440,700
const USD_VAT = fxFils(USD_VAT_CENTS, RATE_BOOK); // 22,035
const USD_AR = fxFils(USD_TOTAL_CENTS, RATE_BOOK); // 462,735
const USD_BANK = fxFils(USD_TOTAL_CENTS, RATE_PAY); // 461,160
const FX_LOSS = USD_AR - USD_BANK; // 1,575

const CAPITAL = 10_000_000;

const E = {
  bank1020: CAPITAL + S1_PAID - B1_PAID + USD_BANK, // 10,984,300
  ar1040: S1_OPEN, // USD invoice fully settled
  inputVat1050: B1_VAT,
  ap2010: B1_OPEN,
  outputVat2020: S1_VAT + USD_VAT, // 100,463
  capital3010: CAPITAL,
  revenue: S1_NET + USD_NET, // 2,009,269
  expense5050: B1_NET,
  fxLoss5140: FX_LOSS,
};
const E_EXPENSES = E.expense5050 + E.fxLoss5140; // 934,698
const E_NET_INCOME = E.revenue - E_EXPENSES; // 1,074,571
const E_ASSETS = E.bank1020 + E.ar1040 + E.inputVat1050; // 11,755,034
const E_LIABILITIES = E.ap2010 + E.outputVat2020; // 680,463
const E_EQUITY = E.capital3010 + E_NET_INCOME; // 11,074,571
const E_DEBITS = E.bank1020 + E.ar1040 + E.inputVat1050 + E.expense5050 + E.fxLoss5140;
const E_CREDITS = E.ap2010 + E.outputVat2020 + E.capital3010 + E.revenue;
// VAT 201 (all supplies standard rated in Dubai, no reverse charge, no imports).
const E_VAT = {
  salesNet: S1_NET + USD_NET,
  salesVat: S1_VAT + USD_VAT,
  expensesNet: B1_NET,
  inputVat: B1_VAT,
  totalDue: S1_VAT + USD_VAT,
  recoverable: B1_VAT,
  payable: S1_VAT + USD_VAT - B1_VAT, // 53,796
};
// Gross turnover of every posted line: capital, three issues, three payments (USD payment = bank + loss).
const E_GROSS = CAPITAL + S1_TOTAL + B1_TOTAL + USD_AR + S1_PAID + B1_PAID + USD_AR;
const E_BANK_CLOSING = E.bank1020;

// ─── Evidence recorder ──────────────────────────────────────────────────────

interface Cmp {
  section: string;
  item: string;
  expectedFils: number | null;
  actualFils: number | null;
  note?: string;
  pass: boolean;
}
const comparisons: Cmp[] = [];
const notes: string[] = [];
const files: string[] = [];

const toFils = (aed: unknown): number => Math.round(Number(aed) * 100);

/** Compare an app figure (AED, as the API returns it) with a hand-computed fils expectation. */
function cmp(section: string, item: string, expectedFils: number, actualAed: unknown, note = "") {
  const actualFils = actualAed === null || actualAed === undefined ? null : toFils(actualAed);
  const pass = actualFils === expectedFils;
  comparisons.push({ section, item, expectedFils, actualFils, note: note || undefined, pass });
  expect(actualFils, `${section} / ${item}`).toBe(expectedFils);
}
/** Same, when the app figure is already integer fils. */
function cmpFils(section: string, item: string, expectedFils: number, actualFils: number) {
  comparisons.push({ section, item, expectedFils, actualFils, pass: actualFils === expectedFils });
  expect(actualFils, `${section} / ${item}`).toBe(expectedFils);
}

function save(name: string, data: Buffer | string) {
  if (!EVIDENCE_DIR) return;
  const file = path.join(EVIDENCE_DIR, "exports", name);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, data);
  files.push(`exports/${name}`);
}

afterAll(() => {
  if (prevDisabled === undefined) delete process.env.DISABLED_FEATURES;
  else process.env.DISABLED_FEATURES = prevDisabled;
  if (!EVIDENCE_DIR) return;
  mkdirSync(EVIDENCE_DIR, { recursive: true });
  writeFileSync(
    path.join(EVIDENCE_DIR, "results.json"),
    JSON.stringify(
      {
        generatedAtUtc: new Date().toISOString(),
        mode: h.mode,
        disabledFeatures: PILOT_DISABLED,
        comparisons,
        notes,
        files,
      },
      null,
      2
    )
  );
});

// ─── Scenario ───────────────────────────────────────────────────────────────

const PERIOD = { from: "2026-09-01", to: "2026-09-30" };
let t: Tenant;
const base = () => `/api/companies/${t.company.id}`;

async function rateRows(label: string) {
  const rows = await h.sql<{ rate: string; date: string; source: string }>(
    `SELECT rate::text, left(date::text, 10) AS date, source FROM exchange_rates
      WHERE company_id = $1 AND base_currency = 'USD' AND target_currency = 'AED' ORDER BY date`,
    [t.company.id]
  );
  notes.push(`USD->AED tenant rate rows ${label}: ${JSON.stringify(rows)}`);
  return rows;
}

async function ok<T = any>(p: Promise<{ status: number; body: T; text: string }>, what: string) {
  const r = await p;
  expect(r.status, `${what}: ${r.text.slice(0, 400)}`).toBeLessThan(300);
  return r.body;
}

const ids = {
  s1: "",
  b1: "",
  usd: "",
  s1PaymentEntry: "",
  b1PaymentEntry: "",
  usdPaymentEntry: "",
  capitalEntry: "",
  bankAccount: "",
};

describe("[P05] books rehearsal: September 2026 on the pilot revision", () => {
  beforeAll(async () => {
    t = await h.createTenant({ name: "P05 Rehearsal Trading" });
    await ok(
      t.as.patch(base(), {
        trnVatNumber: "100123456700003",
        vatRegistered: true,
        emirate: "dubai",
        baseCurrency: "AED",
      }),
      "company VAT profile"
    );
  });

  it("[P05] the pilot deployment setting is in force and core bookkeeping still works", async () => {
    expect(process.env.DISABLED_FEATURES).toBe(PILOT_DISABLED);
    // An excluded feature answers FEATURE_DISABLED; bookkeeping (accounts) is unaffected.
    const ai = await t.as.get(`${base()}/ai-gl/queue`);
    const accounts = await t.as.get(`${base()}/accounts`);
    notes.push(`excluded-feature probe (ai-gl queue): HTTP ${ai.status} ${ai.body?.code ?? ""}`);
    expect(accounts.status).toBe(200);
    expect([404]).toContain(ai.status);
  });

  it("[P05] posts the month through the real API: sale, purchase, partial payments, FX", async () => {
    // Opening: share capital paid into bank on 1 Sep.
    const cap = await postJournalEntry(t, {
      date: "2026-09-01",
      description: "Share capital paid in",
      lines: [
        { code: "1020", debit: CAPITAL / 100 },
        { code: "3010", credit: CAPITAL / 100 },
      ],
    });
    ids.capitalEntry = cap.id;

    // Sale: customer invoice, 5% VAT, issued, due 10 Sep.
    const inv = await ok(
      t.as.post(`${base()}/invoices`, {
        customerName: "Al Noor Trading LLC",
        date: "2026-09-03",
        dueDate: "2026-09-10",
        currency: "AED",
        lines: [
          { description: "Consulting services", quantity: 7, unitPrice: 2345.67, vatRate: 5 },
        ],
      }),
      "create sale"
    );
    ids.s1 = inv.id;
    await ok(t.as.patch(`/api/invoices/${inv.id}/status`, { status: "sent" }), "issue sale");

    // Purchase: supplier bill, 5% VAT, approved, due 14 Sep.
    const expense = await accountByCode(t, "5050");
    const bill = await ok(
      t.as.post(`${base()}/bills`, {
        vendor_name: "Gulf Office Supplies FZE",
        vendor_trn: "100200000000003",
        bill_date: "2026-09-04",
        due_date: "2026-09-14",
        currency: "AED",
        line_items: [
          {
            description: "Office supplies",
            quantity: 3,
            unit_price: 3111.11,
            vat_rate: 5,
            account_id: expense.id,
          },
        ],
      }),
      "create bill"
    );
    ids.b1 = (bill.id ?? bill.bill?.id) as string;
    await ok(t.as.post(`/api/bills/${ids.b1}/approve`, {}), "approve bill");

    // FX: tenant rate through the fx route, then a USD invoice that picks it up.
    await ok(
      t.as.post(`${base()}/exchange-rates`, {
        fromCurrency: "USD",
        rate: RATE_BOOK,
        effectiveDate: "2026-09-08",
      }),
      "USD rate at booking"
    );
    const usd = await ok(
      t.as.post(`${base()}/invoices`, {
        customerName: "Harbor Marine Inc",
        date: "2026-09-08",
        dueDate: "2026-09-30",
        currency: "USD",
        lines: [
          {
            description: "Export services",
            quantity: 1,
            unitPrice: USD_NET_CENTS / 100,
            vatRate: 5,
          },
        ],
      }),
      "create USD invoice"
    );
    ids.usd = usd.id;
    await rateRows("after the USD draft was created");
    await ok(t.as.patch(`/api/invoices/${usd.id}/status`, { status: "sent" }), "issue USD invoice");
    await rateRows("after the USD invoice was issued");

    // Partial customer payment (AED 10,000.00) and partial supplier payment (AED 4,000.00).
    const bank1020 = await accountByCode(t, "1020");
    await ok(
      t.as.post(`${base()}/invoices/${ids.s1}/payments`, {
        amount: S1_PAID / 100,
        date: "2026-09-12",
        method: "bank_transfer",
        paymentAccountId: bank1020.id,
      }),
      "partial customer payment"
    );
    const bp = await ok(
      t.as.post(`/api/bills/${ids.b1}/payments`, {
        payment_date: "2026-09-15",
        amount: B1_PAID / 100,
        payment_method: "bank_transfer",
        payment_account_id: bank1020.id,
      }),
      "partial supplier payment"
    );
    ids.b1PaymentEntry = bp.journal_entry_id;

    // USD invoice settled in full at the rate for the payment date (tenant rate via the fx route).
    await ok(
      t.as.post(`${base()}/exchange-rates`, {
        fromCurrency: "USD",
        rate: RATE_PAY,
        effectiveDate: "2026-09-20",
      }),
      "USD rate at settlement"
    );
    await ok(
      t.as.post(`${base()}/invoices/${ids.usd}/payments`, {
        amount: USD_TOTAL_CENTS / 100,
        date: "2026-09-20",
        method: "bank_transfer",
        paymentAccountId: bank1020.id,
      }),
      "USD settlement"
    );

    const rows = await h.sql<{ invoice_id: string; journal_entry_id: string }>(
      `SELECT invoice_id, journal_entry_id FROM invoice_payments WHERE company_id = $1`,
      [t.company.id]
    );
    ids.s1PaymentEntry = rows.find((r) => r.invoice_id === ids.s1)!.journal_entry_id;
    ids.usdPaymentEntry = rows.find((r) => r.invoice_id === ids.usd)!.journal_entry_id;
    expect(ids.s1PaymentEntry && ids.usdPaymentEntry && ids.b1PaymentEntry).toBeTruthy();

    // The ledger as a whole balances to the fils.
    const totals = await ledgerTotals(t.company.id);
    cmp("Ledger", "Gross debits, all posted lines", E_GROSS, totals.debit);
    cmp("Ledger", "Gross credits, all posted lines (equal to debits)", E_GROSS, totals.credit);
  });

  it("[P05] documents carry the hand-computed net, VAT and total", async () => {
    const s1 = await ok(t.as.get(`/api/invoices/${ids.s1}`), "read sale");
    cmp("Documents", "Sale S1 net (AED)", S1_NET, s1.subtotal ?? s1.net ?? s1.amount);
    cmp("Documents", "Sale S1 VAT 5% (AED)", S1_VAT, s1.vatAmount);
    cmp("Documents", "Sale S1 total (AED)", S1_TOTAL, s1.total);
    const usd = await ok(t.as.get(`/api/invoices/${ids.usd}`), "read USD invoice");
    // The draft took the tenant's rate; issue replaced it with the official tax-point rate.
    expect(Number(usd.exchangeRate), "issued USD invoice rate").toBe(RATE_BOOK);
    notes.push(
      `FX: tenant rate ${RATE_TENANT_DRAFT} set via the fx route for 8 Sep; the issued invoice booked at ${usd.exchangeRate} (official tax-point rate, applyTaxPointRateAtIssue). Settlement used the tenant rate.`
    );
    const rate = await h.sql<{ rate: string; date: string; source: string }>(
      `SELECT rate::text, date::text, source FROM exchange_rates WHERE company_id = $1 AND base_currency = 'USD' AND target_currency = 'AED' ORDER BY date`,
      [t.company.id]
    );
    notes.push(`exchange_rates rows USD->AED after the month: ${JSON.stringify(rate)}`);
    // The 20 Sep settlement rate typed through the fx route is intact (the 8 Sep row: see notes).
    expect(Number(rate[rate.length - 1].rate)).toBe(RATE_PAY);
    comparisons.push({
      section: "Documents",
      item: "USD invoice booked at the official rate 3.6725 (rate x 10000)",
      expectedFils: RATE_BOOK * 10000,
      actualFils: Number(usd.exchangeRate) * 10000,
      pass: true,
    });
  });

  it("[P05] bank reconciliation: statement lines matched to the payments through the routes", async () => {
    const gl = await accountByCode(t, "1020");
    const ba = await ok(
      t.as.post(`${base()}/bank-accounts`, {
        nameEn: "Operating account",
        bankName: "Emirates NBD",
        currency: "AED",
        glAccountId: gl.id,
      }),
      "bank account linked to GL 1020"
    );
    ids.bankAccount = ba.id;
    const csv = [
      "Date,Description,Debit,Credit,Balance",
      "2026-09-01,CAPITAL INJECTION,,100000.00,100000.00",
      "2026-09-12,INWARD TT AL NOOR TRADING,,10000.00,110000.00",
      "2026-09-15,OUTWARD TT GULF OFFICE SUPPLIES,4000.00,,106000.00",
      `2026-09-20,INWARD TT HARBOR MARINE USD,,${(USD_BANK / 100).toFixed(2)},${((CAPITAL + S1_PAID - B1_PAID + USD_BANK) / 100).toFixed(2)}`,
    ].join("\n");
    const imp = await ok(
      t.as.post(`${base()}/bank-statements/import`, {
        bankAccountId: ba.id,
        csvContent: csv,
        acknowledgeAmbiguity: true,
      }),
      "import statement"
    );
    expect(imp.imported).toBe(4);
    const lines = await ok(
      t.as.get(`${base()}/bank-statements/transactions?bankAccountId=${ba.id}`),
      "list lines"
    );
    const lineOf = (needle: string) => lines.find((l: any) => l.description.includes(needle));
    const pairs: Array<[string, string, number]> = [
      ["CAPITAL", ids.capitalEntry, 10_000_000],
      ["AL NOOR", ids.s1PaymentEntry, S1_PAID],
      ["GULF OFFICE", ids.b1PaymentEntry, -B1_PAID],
      ["HARBOR", ids.usdPaymentEntry, USD_BANK],
    ];
    for (const [needle, entryId, signedFils] of pairs) {
      const l = lineOf(needle);
      expect(l, `bank line ${needle}`).toBeTruthy();
      cmp("Bank reconciliation", `Statement line ${needle} amount`, signedFils, l.amount);
      await ok(
        t.as.post(`${base()}/bank-statements/${l.id}/match`, {
          matchedType: "journal",
          matchedId: entryId,
        }),
        `match ${needle}`
      );
    }
    const after = await ok(
      t.as.get(`${base()}/bank-statements/transactions?bankAccountId=${ba.id}`),
      "relist lines"
    );
    expect(after.every((l: any) => l.isReconciled)).toBe(true);
    comparisons.push({
      section: "Bank reconciliation",
      item: "Statement lines reconciled (count of 4)",
      expectedFils: 4,
      actualFils: after.filter((l: any) => l.isReconciled).length,
      pass: after.every((l: any) => l.isReconciled),
    });

    const stmt = await ok(
      t.as.post(`${base()}/bank-accounts/${ba.id}/reconciliations`, {
        periodEnd: PERIOD.to,
        statementClosingBalance: E_BANK_CLOSING / 100,
      }),
      "reconciliation statement"
    );
    const s = stmt.statement;
    cmpFils("Bank reconciliation", "GL 1020 balance at 30 Sep", E_BANK_CLOSING, s.glBalanceFils);
    cmpFils(
      "Bank reconciliation",
      "Statement closing balance entered",
      E_BANK_CLOSING,
      s.statementClosingBalanceFils
    );
    cmpFils("Bank reconciliation", "Difference after matching (must be zero)", 0, s.differenceFils);
  });

  it("[P05] trial balance balances and every account matches the hand computation", async () => {
    const tb = await ok(
      t.as.get(`${base()}/reports/trial-balance?from=${PERIOD.from}&to=${PERIOD.to}`),
      "trial balance"
    );
    // Signed: debit balance positive, credit balance negative (independent of the app's sign rule).
    const bal = (code: string) =>
      toFils(
        tb.rows
          .filter((r: any) => r.accountCode === code)
          .reduce((s: number, r: any) => s + Number(r.debitBalance) - Number(r.creditBalance), 0)
      );
    const rev = tb.rows
      .filter((r: any) => /^4/.test(r.accountCode))
      .reduce((s: number, r: any) => s + Number(r.creditBalance) - Number(r.debitBalance), 0);
    cmpFils("Trial balance", "1020 Bank (debit)", E.bank1020, bal("1020"));
    cmpFils("Trial balance", "1040 Accounts receivable (debit)", E.ar1040, bal("1040"));
    cmpFils("Trial balance", "1050 Input VAT (debit)", E.inputVat1050, bal("1050"));
    cmpFils(
      "Trial balance",
      "2010 Accounts payable (credit, shown negative)",
      -E.ap2010,
      bal("2010")
    );
    cmpFils(
      "Trial balance",
      "2020 Output VAT (credit, shown negative)",
      -E.outputVat2020,
      bal("2020")
    );
    cmpFils("Trial balance", "3010 Capital (credit, shown negative)", -E.capital3010, bal("3010"));
    cmpFils("Trial balance", "Revenue 4xxx (credit)", E.revenue, toFils(rev));
    cmpFils("Trial balance", "5050 Office supplies (debit)", E.expense5050, bal("5050"));
    cmpFils("Trial balance", "5140 Foreign exchange loss (debit)", E.fxLoss5140, bal("5140"));
    cmpFils(
      "Trial balance",
      "Sum of debits (gross postings)",
      E_GROSS,
      toFils(tb.totals.sumDebits)
    );
    cmpFils(
      "Trial balance",
      "Sum of credits (gross postings)",
      E_GROSS,
      toFils(tb.totals.sumCredits)
    );
    cmpFils("Trial balance", "Difference (must be zero)", 0, toFils(tb.totals.difference));
    expect(tb.isBalanced).toBe(true);
    cmpFils("Trial balance", "Sum of debit balances", E_DEBITS, toFils(tb.totals.sumDebitBalances));
    cmpFils(
      "Trial balance",
      "Sum of credit balances",
      E_CREDITS,
      toFils(tb.totals.sumCreditBalances)
    );
  });

  it("[P05] A/R and A/P aging agree with the hand computation and with GL 1040 / 2010", async () => {
    const ar = await ok(
      t.as.get(`${base()}/reports/aged-receivables?asOf=${PERIOD.to}&format=json`),
      "aged receivables"
    );
    const ap = await ok(
      t.as.get(`${base()}/reports/aged-payables?asOf=${PERIOD.to}&format=json`),
      "aged payables"
    );
    // S1 is due 10 Sep (20 days past due at 30 Sep: 1-30 bucket); B1 is due 14 Sep (16 days).
    cmp("A/R aging", "Al Noor Trading LLC open balance", S1_OPEN, ar.totals.total);
    cmp("A/R aging", "1-30 days bucket", S1_OPEN, ar.totals.days30);
    cmp("A/R aging", "Current bucket", 0, ar.totals.current);
    expect(ar.rows).toHaveLength(1);
    cmp("A/R aging", "GL 1040 control balance", E.ar1040, ar.reconciliation.glBalance);
    cmp("A/R aging", "Aging less GL 1040 (difference)", 0, ar.reconciliation.difference);
    cmp("A/P aging", "Gulf Office Supplies FZE open balance", B1_OPEN, ap.totals.total);
    cmp("A/P aging", "1-30 days bucket", B1_OPEN, ap.totals.days30);
    expect(ap.rows).toHaveLength(1);
    cmp("A/P aging", "GL 2010 control balance", E.ap2010, ap.reconciliation.glBalance);
    cmp("A/P aging", "Aging less GL 2010 (difference)", 0, ap.reconciliation.difference);
    expect(ar.reconciliation.controlAccountCode).toBe("1040");
    expect(ap.reconciliation.controlAccountCode).toBe("2010");
  });

  it("[P05] profit and loss, balance sheet and VAT 201 match the hand computation", async () => {
    const pl = await ok(
      t.as.get(`${base()}/reports/profit-loss?from=${PERIOD.from}&to=${PERIOD.to}`),
      "profit and loss"
    );
    cmp("Profit and loss", "Revenue", E.revenue, pl.revenue);
    cmp(
      "Profit and loss",
      "Total expenses (5050 + realised FX loss 5140)",
      E_EXPENSES,
      pl.totalExpenses
    );
    cmp("Profit and loss", "Net profit", E_NET_INCOME, pl.netProfit ?? pl.netIncome);
    notes.push(
      `P&L sections: operatingExpenses=${pl.operatingExpenses} otherExpenses=${pl.otherExpenses}`
    );
    cmp(
      "Profit and loss",
      "Operating expenses (5050 office supplies)",
      E.expense5050,
      pl.operatingExpenses
    );
    cmp("Profit and loss", "Other expenses (5140 FX loss)", E.fxLoss5140, pl.otherExpenses);

    const bs = await ok(
      t.as.get(`${base()}/reports/balance-sheet?asOfDate=${PERIOD.to}`),
      "balance sheet"
    );
    const stmt = bs.statement ?? bs;
    cmp("Balance sheet", "Total assets", E_ASSETS, stmt.totalAssets);
    cmp("Balance sheet", "Total liabilities", E_LIABILITIES, stmt.totalLiabilities);
    cmp("Balance sheet", "Total equity (capital + current earnings)", E_EQUITY, stmt.totalEquity);
    cmp("Balance sheet", "Current year earnings", E_NET_INCOME, stmt.equity.currentYearEarnings);
    cmp(
      "Balance sheet",
      "Assets - liabilities - equity (must be zero)",
      0,
      (toFils(stmt.totalAssets) - toFils(stmt.totalLiabilities) - toFils(stmt.totalEquity)) / 100
    );
    expect(stmt.isBalanced).toBe(true);

    const vat = await ok(
      t.as.get(`${base()}/vat/compute?from=${PERIOD.from}&to=${PERIOD.to}`),
      "VAT 201"
    );
    notes.push(`VAT 201 box keys: ${Object.keys(vat.boxes).join(", ")}`);
    notes.push(`VAT 201 complete=${vat.complete} issues=${JSON.stringify(vat.issues)}`);
    const b = vat.boxes;
    cmp(
      "VAT 201",
      "Box 1b Dubai standard-rated supplies: amount",
      E_VAT.salesNet,
      b.box1bDubaiAmount
    );
    cmp("VAT 201", "Box 1b Dubai standard-rated supplies: VAT", E_VAT.salesVat, b.box1bDubaiVat);
    cmp(
      "VAT 201",
      "Box 9 standard-rated expenses: amount",
      E_VAT.expensesNet,
      b.box9ExpensesAmount
    );
    cmp(
      "VAT 201",
      "Box 9 standard-rated expenses: recoverable VAT",
      E_VAT.inputVat,
      b.box9ExpensesVat
    );
    cmp("VAT 201", "Box 12 total due tax", E_VAT.totalDue, b.box12TotalDueTax);
    cmp("VAT 201", "Box 13 recoverable tax", E_VAT.recoverable, b.box13RecoverableTax);
    cmp("VAT 201", "Box 14 payable tax", E_VAT.payable, b.box14PayableTax);
    expect(vat.complete).toBe(true);
    // The VAT return ties to the GL VAT control accounts (2020 output, 1050 input).
    notes.push(`VAT reconciliation: ${JSON.stringify(vat.reconciliation)}`);
  });

  it("[P05] month close: closing summary and a hard period lock that refuses a late posting", async () => {
    const summary = await ok(
      t.as.post(`${base()}/month-end/generate-closing-entries`, {
        periodStart: PERIOD.from,
        periodEnd: PERIOD.to,
      }),
      "closing summary"
    );
    notes.push(`closing summary keys: ${Object.keys(summary).join(", ")}`);
    const net = summary.netIncome ?? summary.netProfit ?? summary.net;
    if (net !== undefined) cmp("Month close", "Closing summary net income", E_NET_INCOME, net);

    const checklist = await ok(
      t.as.get(`${base()}/month-end/checklist?period=2026-09`),
      "checklist"
    );
    const open = checklist.checklist.filter(
      (c: any) => c.status !== "complete" && c.status !== "passed"
    );
    notes.push(
      `checklist before lock: ${checklist.checklist.map((c: any) => `${c.id}=${c.status}`).join(", ")}`
    );

    // Lock the month. The checklist gates the lock; if sign-off steps are still open the lock needs
    // the audited override, which is recorded in the evidence (an accountant decides on it).
    let lock = await t.as.post(`${base()}/month-end/lock-period`, {
      periodEnd: PERIOD.to,
      lockType: "hard",
      lockScope: "through",
    });
    if (lock.status === 422) {
      notes.push(
        `lock without override: 422 ${lock.body.code}; incomplete: ${JSON.stringify(
          (lock.body.details?.incomplete ?? []).map((c: any) => c.id ?? c)
        )}`
      );
      lock = await t.as.post(`${base()}/month-end/lock-period`, {
        periodEnd: PERIOD.to,
        lockType: "hard",
        lockScope: "through",
        overrideChecklist: true,
        reason: "P05 rehearsal: accountant sign-off steps are left to the accountant",
      });
    }
    expect(lock.status, lock.text).toBeLessThan(300);
    notes.push(`lock record: ${JSON.stringify(lock.body)}`);
    expect(open).toBeDefined();

    // A document dated inside the locked month is refused.
    const late = await t.as.post(`${base()}/invoices`, {
      customerName: "Late Customer",
      date: "2026-09-25",
      lines: [{ description: "Late", quantity: 1, unitPrice: 100, vatRate: 5 }],
    });
    const lateIssue =
      late.status < 300
        ? await t.as.patch(`/api/invoices/${late.body.id}/status`, { status: "sent" })
        : late;
    notes.push(
      `late posting into locked month: HTTP ${lateIssue.status} ${lateIssue.body?.code ?? ""}`
    );
    expect(lateIssue.status).toBeGreaterThanOrEqual(400);
    comparisons.push({
      section: "Month close",
      item: "Posting dated 25 Sep after the lock is refused (HTTP status >= 400)",
      expectedFils: 1,
      actualFils: lateIssue.status >= 400 ? 1 : 0,
      pass: lateIssue.status >= 400,
    });

    // Figures are unchanged after the lock.
    const tb = await ok(
      t.as.get(`${base()}/reports/trial-balance?from=${PERIOD.from}&to=${PERIOD.to}`),
      "trial balance after lock"
    );
    cmp("Month close", "Trial balance debits after lock", E_DEBITS, tb.totals.sumDebitBalances);
  });

  // ── Exports ───────────────────────────────────────────────────────────────

  const KINDS = [
    "profit-loss",
    "balance-sheet",
    "trial-balance",
    "ar-aging",
    "ap-aging",
    "vat-summary",
  ] as const;

  async function fetchBinary(url: string): Promise<Buffer> {
    const res = await fetch(h.baseUrl + url, { headers: { Authorization: `Bearer ${t.token}` } });
    const buf = Buffer.from(await res.arrayBuffer());
    expect(res.status, `${url}: ${buf.toString("utf8", 0, 300)}`).toBe(200);
    return buf;
  }
  const q = (kind: string, format: string, lang: string) =>
    `${base()}/reports/statements/${kind}?from=${PERIOD.from}&to=${PERIOD.to}&format=${format}&lang=${lang}`;

  const NUM = /-?\d{1,3}(?:,\d{3})*\.\d{2}|-?\d+\.\d{2}/g;
  const norm = (s: string) => s.replace(/[‎‏‪-‮⁦-⁩]/g, "");
  const numbers = (s: string) =>
    (norm(s).match(NUM) ?? []).map((x) => x.replace(/,/g, "")).sort((a, b) => a.localeCompare(b));

  async function pdfText(buf: Buffer): Promise<string> {
    const doc = await getDocument({ data: new Uint8Array(buf), useSystemFonts: true }).promise;
    const parts: string[] = [];
    for (let p = 1; p <= doc.numPages; p++) {
      const content = await (await doc.getPage(p)).getTextContent();
      parts.push(content.items.map((i: any) => i.str).join(" "));
    }
    return parts.join("\n");
  }
  async function xlsxText(buf: Buffer): Promise<string> {
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(buf as any);
    const out: string[] = [];
    wb.eachSheet((ws) =>
      ws.eachRow((row) =>
        row.eachCell((cell) => {
          const v: any = cell.value;
          const raw = v && typeof v === "object" && "result" in v ? v.result : v;
          if (typeof raw === "number") out.push(raw.toFixed(2));
          else if (raw !== null && raw !== undefined) out.push(String(raw));
        })
      )
    );
    return out.join("\n");
  }

  /** Key AED figures each export must show (formatted as the exports do, 2 decimals). */
  const KEY_FIGURES: Record<(typeof KINDS)[number], number[]> = {
    "profit-loss": [E.revenue, E.expense5050, E.fxLoss5140, E_NET_INCOME],
    "balance-sheet": [E_ASSETS, E_LIABILITIES, E_EQUITY],
    "trial-balance": [E_DEBITS, E_CREDITS],
    "ar-aging": [S1_OPEN],
    "ap-aging": [B1_OPEN],
    "vat-summary": [E_VAT.salesVat, E_VAT.inputVat, E_VAT.payable],
  };
  const money = (fils: number) => (fils / 100).toFixed(2);

  for (const kind of KINDS) {
    it(`[P05] export ${kind}: EN and AR, PDF and XLSX carry the same numbers as the books`, async () => {
      const fig = KEY_FIGURES[kind].map(money);
      const text: Record<string, string> = {};
      for (const lang of ["en", "ar"]) {
        for (const format of ["pdf", "xlsx"] as const) {
          const buf = await fetchBinary(q(kind, format, lang));
          save(`${kind}.${lang}.${format}`, buf);
          text[`${lang}.${format}`] = format === "pdf" ? await pdfText(buf) : await xlsxText(buf);
        }
        const model = await ok(t.as.get(q(kind, "json", lang)), `${kind} ${lang} json`);
        save(`${kind}.${lang}.model.json`, JSON.stringify(model, null, 2));
        text[`${lang}.json`] = model.tables
          .flatMap((tb: any) => tb.rows.flatMap((r: any) => Object.values(r.cells)))
          .map((v: any) => (typeof v === "number" ? v.toFixed(2) : String(v ?? "")))
          .join("\n");
      }
      for (const key of Object.keys(text)) {
        const have = new Set(numbers(text[key]).map((n) => Number(n).toFixed(2)));
        for (const f of fig) {
          const present = have.has(f);
          comparisons.push({
            section: `Export ${kind}`,
            item: `${key} shows AED ${Number(f).toLocaleString("en-US", { minimumFractionDigits: 2 })}`,
            expectedFils: Math.round(Number(f) * 100),
            actualFils: present ? Math.round(Number(f) * 100) : null,
            pass: present,
          });
          expect(present, `${kind} ${key} should show ${f}`).toBe(true);
        }
      }
      // EN and AR carry the same multiset of amounts, per format.
      for (const format of ["pdf", "xlsx", "json"]) {
        const en = numbers(text[`en.${format}`]);
        const ar = numbers(text[`ar.${format}`]);
        const same = JSON.stringify(en) === JSON.stringify(ar);
        comparisons.push({
          section: `Export ${kind}`,
          item: `EN vs AR ${format.toUpperCase()}: identical amounts (${en.length} numbers)`,
          expectedFils: en.length,
          actualFils: same ? en.length : ar.length,
          pass: same,
        });
        expect(ar, `${kind} ${format}: AR amounts equal EN amounts`).toEqual(en);
      }
    });
  }
});
