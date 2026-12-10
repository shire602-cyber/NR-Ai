/**
 * T-1087: an opening trial balance can carry a foreign-currency bank balance (currency and the
 * balance in that currency), so the account can be linked to a USD bank account and reconciled.
 * Also proves the fix for a company that already imported the balance in AED only.
 */
import { describe, expect, it } from "vitest";
import { ledgerTotals, useHarness, type Tenant } from "./harness";

const h = useHarness();
const CUT_OVER = "2025-12-31";
const HEAD = "Account Code,Account Name,Debit,Credit,Currency,Foreign Debit,Foreign Credit\n";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function svc() {
  return await import("../../server/services/migration-import");
}

async function account(t: Tenant, code: string, name: string, type: string, sub: string) {
  const r = await h.sql<{ id: string }>(
    `INSERT INTO accounts (company_id, code, name_en, type, sub_type, is_active)
     VALUES ($1, $2, $3, $4, $5, true) RETURNING id`,
    [t.company.id, code, name, type, sub]
  );
  return r[0].id;
}

async function chart(t: Tenant) {
  return {
    usd: await account(t, "1025", "USD Current", "asset", "bank"),
    eq: await account(t, "3999", "Capital", "equity", "owner_equity"),
    cash: await account(t, "1028", "Petty cash", "asset", "cash"),
    other: await account(t, "1090", "Prepaid", "asset", "other_current_asset"),
    bank2: await account(t, "1029", "Other bank", "asset", "bank"),
  };
}

async function preview(t: Tenant, csv: string) {
  const s = await svc();
  const p = await s.previewImport({
    companyId: t.company.id,
    userId: t.user.id,
    kind: "trial_balance",
    sourceSystem: "generic",
    csv,
    fileName: "tb.csv",
    cutOverDate: CUT_OVER,
    arApMode: "balance",
  });
  return s.validateImport(t.company.id, p.id);
}

const errors = (v: { issues: Array<{ level: string; code: string }> }) =>
  v.issues.filter((i) => i.level === "error").map((i) => i.code);

async function commit(t: Tenant, csv: string) {
  const v = await preview(t, csv);
  expect(errors(v), JSON.stringify(v.issues)).toEqual([]);
  return (await svc()).commitImport(t.company.id, v.id, t.user.id);
}

const USD_OK = HEAD + "1025,USD Current,4533.99,,USD,1234.57,\n3999,Capital,,4533.99,,,\n";

describe("T-1087 trial balance with a foreign-currency bank balance", () => {
  it("imports the USD amount, links a USD bank account and reconciles to zero", async () => {
    const t = await h.createTenant({ name: "TbUsd" });
    const c = await chart(t);
    await commit(t, USD_OK);
    const [line] = await h.sql<Record<string, string>>(
      `SELECT jl.debit::text, jl.credit::text, jl.foreign_currency, jl.foreign_debit::text,
              jl.foreign_credit::text, jl.exchange_rate::text
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = $1 AND jl.account_id = $2`,
      [t.company.id, c.usd]
    );
    // Base is exact to the fils; the rate is only base / foreign at 6 decimals.
    expect(Number(line.debit)).toBe(4533.99);
    expect(line.foreign_currency).toBe("USD");
    expect(Number(line.foreign_debit)).toBe(1234.57);
    expect(Number(line.foreign_credit)).toBe(0);
    expect(Number(line.exchange_rate)).toBeCloseTo(3.672526, 6);

    const bank = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "USD Current",
      bankName: "FAB",
      currency: "USD",
      glAccountId: c.usd,
    });
    expect(bank.status, bank.text).toBe(201);
    const q = `${base(t)}/bank-accounts/${bank.body.id}/reconciliation-statement?periodEnd=2026-01-31&statementClosingBalance=1234.57`;
    const stmt = await t.as.get(q);
    expect(stmt.status, stmt.text).toBe(200);
    expect(stmt.body).toMatchObject({ currency: "USD", glBalanceFils: 123457, differenceFils: 0 });
    const draft = await t.as.post(`${base(t)}/bank-accounts/${bank.body.id}/reconciliations`, {
      periodEnd: "2026-01-31",
      statementClosingBalance: "1234.57",
    });
    expect(draft.status, draft.text).toBe(201);
    const signed = await t.as.post(`${base(t)}/bank-reconciliations/${draft.body.id}/sign-off`, {});
    expect(signed.status, signed.text).toBe(200);
  });

  it("without the new columns the USD bank cannot be linked (the problem)", async () => {
    const t = await h.createTenant({ name: "TbNoFx" });
    const c = await chart(t);
    await commit(t, HEAD + "1025,USD Current,4533.99,,,,\n3999,Capital,,4533.99,,,\n");
    const bank = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "USD Current",
      bankName: "FAB",
      currency: "USD",
      glAccountId: c.usd,
    });
    expect(bank.status).toBe(409);
    expect(bank.body.code).toBe("BANK_ACCOUNT_GL_CURRENCY_CONFLICT");
  });

  it.each([
    [
      "currency without an amount",
      "1025,USD Current,100.00,,USD,,\n3999,Capital,,100.00,,,\n",
      "V_FOREIGN_AMOUNT_REQUIRED",
    ],
    [
      "amount without a currency",
      "1025,USD Current,100.00,,,27.23,\n3999,Capital,,100.00,,,\n",
      "FOREIGN_CURRENCY_REQUIRED",
    ],
    [
      "foreign amount on the wrong side",
      "1025,USD Current,100.00,,USD,,27.23\n3999,Capital,,100.00,,,\n",
      "FOREIGN_SIDE_MISMATCH",
    ],
    [
      "not a bank or cash account",
      "1090,Prepaid,100.00,,USD,27.23,\n3999,Capital,,100.00,,,\n",
      "V_FOREIGN_NOT_BANK",
    ],
    [
      "rows of one account disagree on currency",
      "1025,USD Current,100.00,,USD,27.23,\n1025,USD Current,50.00,,EUR,12.00,\n3999,Capital,,150.00,,,\n",
      "V_FOREIGN_CURRENCY_DISAGREE",
    ],
    [
      "a base-amount row mixed with a USD row",
      "1025,USD Current,100.00,,USD,27.23,\n1025,USD Current,50.00,,,,\n3999,Capital,,150.00,,,\n",
      "V_FOREIGN_CURRENCY_DISAGREE",
    ],
    [
      "invalid currency code",
      "1025,USD Current,100.00,,US,27.23,\n3999,Capital,,100.00,,,\n",
      "INVALID_CURRENCY",
    ],
    [
      "foreign amount on the company currency",
      "1025,USD Current,100.00,,AED,50.00,\n3999,Capital,,100.00,,,\n",
      "V_FOREIGN_AMOUNT_ON_BASE",
    ],
  ])("refuses: %s", async (_name, rows, code) => {
    const t = await h.createTenant({ name: "TbErr" });
    await chart(t);
    const v = await preview(t, HEAD + rows);
    expect(errors(v)).toContain(code);
    await expect((await svc()).commitImport(t.company.id, v.id, t.user.id)).rejects.toMatchObject({
      code: "IMPORT_HAS_ERRORS",
    });
  });

  it("adds two rows of one account and agrees on the sum", async () => {
    const t = await h.createTenant({ name: "TbTwoRows" });
    const c = await chart(t);
    await commit(
      t,
      HEAD +
        "1025,USD Current,1000.00,,USD,272.00,\n1025,USD Current,500.00,,USD,136.00,\n3999,Capital,,1500.00,,,\n"
    );
    const [line] = await h.sql<Record<string, string>>(
      `SELECT jl.debit::text, jl.foreign_debit::text FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = $1 AND jl.account_id = $2`,
      [t.company.id, c.usd]
    );
    expect([Number(line.debit), Number(line.foreign_debit)]).toEqual([1500, 408]);
  });

  it("refuses a foreign bank link with a balance and no foreign amount, naming the account", async () => {
    const t = await h.createTenant({ name: "TbLinked" });
    const c = await chart(t);
    const bank = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "USD Current",
      bankName: "FAB",
      currency: "USD",
      glAccountId: c.usd,
    });
    expect(bank.status, bank.text).toBe(201);
    const v = await preview(t, HEAD + "1025,USD Current,100.00,,,,\n3999,Capital,,100.00,,,\n");
    expect(errors(v)).toContain("V_FOREIGN_AMOUNT_MISSING_FOR_BANK");
    expect(v.issues.find((i) => i.code === "V_FOREIGN_AMOUNT_MISSING_FOR_BANK")?.message).toContain(
      "1025"
    );
    // A currency that differs from the linked bank account's.
    const eur = await preview(
      t,
      HEAD + "1025,USD Current,100.00,,EUR,25.00,\n3999,Capital,,100.00,,,\n"
    );
    expect(errors(eur)).toContain("V_FOREIGN_CURRENCY_MISMATCH");
    // The right currency passes.
    expect(
      errors(
        await preview(t, HEAD + "1025,USD Current,100.00,,USD,27.23,\n3999,Capital,,100.00,,,\n")
      )
    ).toEqual([]);
  });

  it("warns once, listing the bank accounts whose currency is unknown", async () => {
    const t = await h.createTenant({ name: "TbWarn" });
    await chart(t);
    const v = await preview(
      t,
      "Account Code,Account Name,Debit,Credit\n1025,USD Current,100.00,\n1029,Other bank,50.00,\n1028,Petty cash,10.00,\n3999,Capital,,160.00\n"
    );
    expect(errors(v)).toEqual([]);
    const w = v.issues.filter((i) => i.code === "V_BANK_CURRENCY_UNKNOWN");
    expect(w).toHaveLength(1);
    expect(w[0].level).toBe("warning");
    expect(w[0].message).toContain("1025, 1029");
    expect(w[0].message).not.toContain("1028");
    // A plain Currency column of the company currency neither errors nor changes the posting.
    const plain = await preview(
      t,
      "Account Code,Account Name,Debit,Credit,Currency\n1025,USD Current,100.00,,AED\n3999,Capital,,100.00,AED\n"
    );
    expect(errors(plain)).toEqual([]);
  });

  it("posts the same figures as before for a file without the new columns", async () => {
    const t = await h.createTenant({ name: "TbPlain" });
    const c = await chart(t);
    await commit(
      t,
      "Account Code,Account Name,Debit,Credit,Currency\n1025,USD Current,250.50,,AED\n1090,Prepaid,10.00,,AED\n3999,Capital,,260.50,AED\n"
    );
    const lines = await h.sql<Record<string, string | null>>(
      `SELECT jl.account_id, jl.debit::text, jl.credit::text, jl.foreign_currency, jl.foreign_debit::text,
              jl.exchange_rate::text
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = $1 ORDER BY jl.debit DESC`,
      [t.company.id]
    );
    expect(lines).toHaveLength(3);
    for (const l of lines) {
      expect(l.foreign_currency).toBeNull();
      expect(Number(l.foreign_debit ?? 0)).toBe(0);
      expect(Number(l.exchange_rate)).toBe(1); // the column default, as before
    }
    expect(lines.map((l) => [l.account_id, Number(l.debit), Number(l.credit)])).toEqual([
      [c.usd, 250.5, 0],
      [c.other, 10, 0],
      [c.eq, 0, 260.5],
    ]);
  });

  it("a revaluation and a year-end close afterwards still balance", async () => {
    const t = await h.createTenant({ name: "TbReval" });
    const c = await chart(t);
    await commit(t, USD_OK);
    const bank = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "USD Current",
      bankName: "FAB",
      currency: "USD",
      glAccountId: c.usd,
    });
    expect(bank.status, bank.text).toBe(201);
    expect(
      (
        await t.as.post(`${base(t)}/exchange-rates`, {
          fromCurrency: "USD",
          toCurrency: "AED",
          rate: 3.7,
          effectiveDate: "2026-01-31",
        })
      ).status
    ).toBe(201);
    const run = await t.as.post(`${base(t)}/exchange-rates/revalue`, { asOf: "2026-01-31" });
    expect(run.status, run.text).toBe(201);
    expect(run.body.posted, run.text).toBe(true);
    const [bal] = await h.sql<{ net: string }>(
      `SELECT (SUM(jl.debit) - SUM(jl.credit))::text AS net FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = $1 AND je.status = 'posted' AND jl.account_id = $2
          AND je.date::date <= DATE '2026-01-31'`,
      [t.company.id, c.usd]
    );
    // 1,234.57 USD at 3.70 = 4,567.91 AED: the revaluation moved only the base figure.
    expect(Number(bal.net)).toBe(4567.91);
    const settings = await t.as.put(`${base(t)}/month-end/settings`, {
      requireChecklistToLock: false,
    });
    expect(settings.status, settings.text).toBe(200);
    const close = await t.as.post(`${base(t)}/month-end/year-end-close`, {
      fiscalYearEnd: "2025-12-31",
      hardClose: false,
      reason: "T-1087 test close",
    });
    expect(close.status, close.text).toBe(201);
    const totals = await ledgerTotals(t.company.id);
    expect(totals.debit).toBe(totals.credit);
  });
});

describe("T-1087 fix for a company that already imported the balance in AED only", () => {
  it("moves the balance to a new account with the USD amount, links it and reconciles", async () => {
    const t = await h.createTenant({ name: "TbFixPath" });
    const c = await chart(t);
    // Already imported in AED only: 3,672.50 on the old bank account.
    await commit(t, HEAD + "1025,USD Current,3672.50,,,,\n3999,Capital,,3672.50,,,\n");
    const bank = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "USD Current",
      bankName: "FAB",
      currency: "USD",
      glAccountId: c.usd,
    });
    expect(bank.status).toBe(409); // linking is refused: the old account has AED-only postings

    // 1. Banking > add the bank account in USD: it gets a ledger account of its own.
    const created = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "USD Current",
      bankName: "FAB",
      currency: "USD",
    });
    expect(created.status, created.text).toBe(201);
    // 2. Chart of accounts > add a bank-type account for it (the one the journal will use).
    const acc = await t.as.post(`${base(t)}/accounts`, {
      code: "1099",
      nameEn: "USD Current (go-live)",
      type: "asset",
      subType: "bank",
    });
    expect(acc.status, acc.text).toBeLessThan(300);
    const newGl = acc.body.id as string;

    // 3. Journal entry dated the go-live day, exactly what Journal.tsx sends: the USD line has a
    //    currency and a USD amount only (converted at the Exchange Rates rate), the old line AED.
    expect(
      (
        await t.as.post(`${base(t)}/exchange-rates`, {
          fromCurrency: "USD",
          toCurrency: "AED",
          rate: 3.6725,
          effectiveDate: CUT_OVER,
        })
      ).status
    ).toBe(201);
    const jr = await t.as.post(`${base(t)}/journal`, {
      date: CUT_OVER,
      memo: "Move USD balance to the USD bank account",
      status: "posted",
      lines: [
        { accountId: newGl, foreignCurrency: "USD", foreignDebit: 1000 },
        { accountId: c.usd, credit: 3672.5 },
      ],
    });
    expect(jr.status, jr.text).toBeLessThan(300);

    // 4. Banking > the account's ledger link > choose the new account.
    const link = await t.as.patch(`${base(t)}/bank-accounts/${created.body.id}`, {
      glAccountId: newGl,
    });
    expect(link.status, link.text).toBe(200);
    // 5. Reconcile: the statement's closing balance is 1,000.00 USD.
    const q = `${base(t)}/bank-accounts/${created.body.id}/reconciliation-statement?periodEnd=2026-01-31&statementClosingBalance=1000.00`;
    const stmt = await t.as.get(q);
    expect(stmt.status, stmt.text).toBe(200);
    expect(stmt.body.currency).toBe("USD");
    expect(stmt.body.glBalanceFils).toBe(100000);
    // The journal is an ordinary entry, so before it is matched it is a deposit in transit.
    expect(stmt.body.differenceFils).toBe(100000);
    // 6. Banking > import the statement; its first line is the balance brought forward.
    const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
      bankAccountId: created.body.id,
      csvContent: "Date,Description,Amount\n2025-12-31,Balance brought forward,1000.00\n",
    });
    expect(imp.status, imp.text).toBeLessThan(300);
    const [tx] = await h.sql<{ id: string }>(
      `SELECT id FROM bank_transactions WHERE company_id = $1 AND deleted_at IS NULL`,
      [t.company.id]
    );
    // 7. Reconcile that line to the journal entry (Banking > match > journal entry).
    const match = await t.as.post(`${base(t)}/bank-statements/${tx.id}/match`, {
      matchedType: "journal",
      matchedId: jr.body.id,
    });
    expect(match.status, match.text).toBeLessThan(300);
    const after = await t.as.get(q);
    expect(after.body).toMatchObject({ differenceFils: 0, depositsInTransitFils: 0 });
    const draft = await t.as.post(`${base(t)}/bank-accounts/${created.body.id}/reconciliations`, {
      periodEnd: "2026-01-31",
      statementClosingBalance: "1000.00",
    });
    expect(draft.status, draft.text).toBe(201);
    expect(
      (await t.as.post(`${base(t)}/bank-reconciliations/${draft.body.id}/sign-off`, {})).status
    ).toBe(200);
  });
});

describe("T-1087 follow-ups", () => {
  it.each(["DHS", "Dhs", "DH", "د.إ", "Dhs."])(
    "reads %s in the Currency column as AED",
    async (w) => {
      const t = await h.createTenant({ name: "TbDhs" });
      await chart(t);
      const v = await preview(
        t,
        `${HEAD}1025,USD Current,100.00,,${w},,\n3999,Capital,,100.00,${w},,\n`
      );
      expect(errors(v)).toEqual([]);
    }
  );

  it("on a non-bank account only asks to clear the currency, not for a foreign amount", async () => {
    const t = await h.createTenant({ name: "TbNotBankMsg" });
    await chart(t);
    const v = await preview(t, `${HEAD}1090,Prepaid,100.00,,USD,,\n3999,Capital,,100.00,,,\n`);
    expect(errors(v)).toEqual(["V_FOREIGN_NOT_BANK"]);
    const msg = v.issues.find((i) => i.code === "V_FOREIGN_NOT_BANK")!.message;
    expect(msg).toContain("clear the Currency cell");
    expect(msg).not.toContain("Foreign Debit");
  });

  it("treats an empty currency on a linked bank account as the company currency", async () => {
    const t = await h.createTenant({ name: "TbEmptyBankCur" });
    const c = await chart(t);
    await h.sql(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
       VALUES ($1, 'Blank cur', 'FAB', '', $2)`,
      [t.company.id, c.usd]
    );
    expect(
      errors(await preview(t, `${HEAD}1025,USD Current,100.00,,,,\n3999,Capital,,100.00,,,\n`))
    ).toEqual([]);
    expect(
      errors(
        await preview(t, `${HEAD}1025,USD Current,100.00,,USD,27.23,\n3999,Capital,,100.00,,,\n`)
      )
    ).toContain("V_FOREIGN_CURRENCY_MISMATCH");
  });
});
