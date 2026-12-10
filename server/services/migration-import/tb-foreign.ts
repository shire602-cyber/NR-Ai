/**
 * T-1087: foreign-currency bank balances in an opening trial balance.
 *
 * A trial balance row may carry a currency and the balance in that currency. The foreign amount is
 * never guessed: it is the figure the file states, and the ledger line keeps the base amount
 * exactly as the file gives it (the rate stored on the line is only base / foreign, rounded to 6
 * decimals, so the books can later be reconciled against a foreign statement). Posted opening
 * balances are never rewritten; a file without the new columns behaves exactly as before.
 *
 * Pure checks live here (no database) so validateImport and commitTrialBalance share one rule.
 */
import Decimal from "decimal.js";
import { fromFils } from "../../../shared/money";
import { pq } from "../connectors/pq";

export interface TbForeignRow {
  code: string;
  debitFils: number;
  creditFils: number;
  /** ISO code typed in the file; null when the cell was blank or held no usable code. */
  currency?: string | null;
  /** Foreign balance in minor units, debit positive and credit negative; null when absent. */
  foreignFils?: number | null;
}

export interface TbAccount {
  id: string;
  code: string;
  sub_type: string | null;
}

export interface TbForeignIssue {
  row: number | null;
  level: "error" | "warning";
  code: string;
  message: string;
}

/** What an account's line carries when the file gives a foreign balance. */
export interface TbForeignPlan {
  currency: string;
  /** Signed like the base net: debit positive, credit negative. */
  foreignFils: number;
  /** 1 foreign unit = rate base units, base / foreign at 6 decimals. */
  rate: string;
}

interface Aggregate {
  firstRow: number;
  baseNet: number;
  foreignNet: number;
  currencies: Set<string>;
  declaredBase: boolean;
}

const MAX_RATE = 999_999_999;

/** Base / foreign rounded half-up to 6 decimals, or null when it does not fit the ledger's rate. */
export function rateFromAmounts(baseFils: number, foreignFils: number): string | null {
  if (!baseFils || !foreignFils) return null;
  const r = new Decimal(Math.abs(baseFils)).div(Math.abs(foreignFils));
  const rounded = r.toDecimalPlaces(6, Decimal.ROUND_HALF_UP);
  if (rounded.lte(0) || rounded.gt(MAX_RATE)) return null;
  return rounded.toFixed(6).replace(/\.?0+$/, "");
}

function aggregate(rows: readonly TbForeignRow[], base: string): Map<string, Aggregate> {
  const out = new Map<string, Aggregate>();
  rows.forEach((r, i) => {
    const code = String(r.code);
    const a = out.get(code) ?? {
      firstRow: i + 1,
      baseNet: 0,
      foreignNet: 0,
      currencies: new Set<string>(),
      declaredBase: false,
    };
    const net = Number(r.debitFils) - Number(r.creditFils);
    a.baseNet += net;
    const cur = r.currency ? String(r.currency).toUpperCase() : "";
    if (cur && cur !== base) {
      a.currencies.add(cur);
      a.foreignNet += Number(r.foreignFils ?? 0);
    } else {
      a.currencies.add(base);
      if (cur === base) a.declaredBase = true;
    }
    out.set(code, a);
  });
  return out;
}

/** Foreign plan per account code, for a file the validation accepted. */
export function foreignPlans(
  rows: readonly TbForeignRow[],
  base: string
): Map<string, TbForeignPlan> {
  const plans = new Map<string, TbForeignPlan>();
  for (const [code, a] of aggregate(rows, base)) {
    const foreign = [...a.currencies].filter((c) => c !== base);
    if (foreign.length !== 1 || a.currencies.size !== 1 || !a.foreignNet || !a.baseNet) continue;
    const rate = rateFromAmounts(a.baseNet, a.foreignNet);
    if (rate) plans.set(code, { currency: foreign[0], foreignFils: a.foreignNet, rate });
  }
  return plans;
}

/** Dirham spellings people type in a Currency column; they all mean AED. */
const AED_WORDS = new Set(["DHS", "DH", "\u062f.\u0625", "\u062f\u0625"]);

/** Currency cell -> upper-case text, with the common dirham spellings read as AED. */
export function normaliseCurrencyCell(raw: string): string {
  const s = raw.trim().toUpperCase();
  return AED_WORDS.has(s.replace(/\.+$/, "")) || AED_WORDS.has(s) ? "AED" : s;
}

/** Currencies of the bank accounts linked to each GL account (tenant scoped). */
export async function linkedBankCurrencies(companyId: string): Promise<Map<string, string[]>> {
  const { rows } = await pq<{ gl_account_id: string; currency: string | null }>(
    `SELECT gl_account_id, currency FROM bank_accounts
      WHERE company_id = $1 AND gl_account_id IS NOT NULL`,
    [companyId]
  );
  const out = new Map<string, string[]>();
  for (const r of rows) {
    const list = out.get(r.gl_account_id) ?? [];
    list.push((r.currency || "").toUpperCase());
    out.set(r.gl_account_id, list);
  }
  return out;
}

const isCashOrBank = (a: TbAccount) => a.sub_type === "bank" || a.sub_type === "cash";
const sign = (n: number) => (n > 0 ? 1 : n < 0 ? -1 : 0);

/** Every foreign-currency check of one trial balance file against the chart and the bank links. */
export function checkTbForeign(
  rows: readonly TbForeignRow[],
  accounts: ReadonlyMap<string, TbAccount>,
  linked: ReadonlyMap<string, string[]>,
  base: string
): TbForeignIssue[] {
  const issues: TbForeignIssue[] = [];
  const err = (row: number | null, code: string, message: string) =>
    issues.push({ row, level: "error", code, message });

  rows.forEach((r, i) => {
    const row = i + 1;
    const code = String(r.code);
    const cur = r.currency ? String(r.currency).toUpperCase() : "";
    const net = Number(r.debitFils) - Number(r.creditFils);
    const foreign = Number(r.foreignFils ?? 0);
    if (!cur || cur === base) {
      if (cur === base && foreign && foreign !== net) {
        err(
          row,
          "FOREIGN_AMOUNT_ON_BASE",
          `Account ${code}: the currency is ${base}, the company currency, so the foreign amount must equal the debit or credit; clear the foreign columns or change the currency`
        );
      }
      return;
    }
    const acct = accounts.get(code);
    const banks = acct ? (linked.get(acct.id) ?? []).map((c) => c || base) : [];
    if (!foreign && acct && !isCashOrBank(acct) && !banks.length) {
      err(
        row,
        "FOREIGN_NOT_BANK",
        `Account ${code} is not a bank or cash account: if its debit and credit are already in ${base}, clear the Currency cell`
      );
      return;
    }
    if (!foreign) {
      err(
        row,
        "FOREIGN_AMOUNT_REQUIRED",
        `Account ${code}: the currency is ${cur} but the ${cur} amount is missing; add it in the Foreign Debit or Foreign Credit column (it is never worked out from a rate), or leave the currency blank for a ${base} balance`
      );
      return;
    }
    if (sign(foreign) !== sign(net)) {
      err(
        row,
        "FOREIGN_SIDE_MISMATCH",
        `Account ${code}: the ${cur} amount must be on the same side (debit or credit) as the ${base} amount`
      );
    }
    if (!acct) return; // unknown account: reported elsewhere
    if (!isCashOrBank(acct) && !banks.length) {
      err(
        row,
        "FOREIGN_NOT_BANK",
        `Account ${code} is not a bank or cash account: a foreign-currency amount can only be given for a bank or cash account`
      );
    } else if (banks.some((c) => c !== cur)) {
      err(
        row,
        "FOREIGN_CURRENCY_MISMATCH",
        `Account ${code} is linked to a bank account held in ${[...new Set(banks)].join(", ")}, not ${cur}; use that currency or relink the bank account first`
      );
    }
  });

  const unknownBank: string[] = [];
  for (const [code, a] of aggregate(rows, base)) {
    const acct = accounts.get(code);
    const foreign = [...a.currencies].filter((c) => c !== base);
    if (a.currencies.size > 1) {
      err(
        a.firstRow,
        "FOREIGN_CURRENCY_DISAGREE",
        `Account ${code} appears on more than one row with different currencies (${[...a.currencies].join(", ")}); give every row of an account the same currency`
      );
      continue;
    }
    if (foreign.length === 1) {
      if (a.foreignNet === 0) continue; // a missing amount is reported on its row
      if (a.baseNet === 0 ? a.foreignNet !== 0 : sign(a.foreignNet) !== sign(a.baseNet)) {
        err(
          a.firstRow,
          "FOREIGN_ACCOUNT_SIDE_MISMATCH",
          `Account ${code}: the rows add up to a ${foreign[0]} balance on a different side (or of a different size relative to zero) than the ${base} balance`
        );
      } else if (a.baseNet !== 0 && !rateFromAmounts(a.baseNet, a.foreignNet)) {
        err(
          a.firstRow,
          "FOREIGN_RATE_OUT_OF_RANGE",
          `Account ${code}: ${fromFils(Math.abs(a.baseNet))} ${base} against ${fromFils(Math.abs(a.foreignNet))} ${foreign[0]} gives a rate the ledger cannot store; check the two amounts`
        );
      }
      continue;
    }
    if (!acct || a.baseNet === 0) continue;
    const banks = (linked.get(acct.id) ?? []).map((c) => c || base);
    if (banks.some((c) => c !== base)) {
      err(
        a.firstRow,
        "FOREIGN_AMOUNT_MISSING_FOR_BANK",
        `Account ${code} is linked to a bank account held in ${[...new Set(banks.filter((c) => c !== base))].join(", ")} and has a balance, but the file gives no foreign amount; add the currency and the foreign amount (Foreign Debit / Foreign Credit), or the account can never be reconciled`
      );
    } else if (acct.sub_type === "bank" && !banks.length && !a.declaredBase) {
      unknownBank.push(code);
    }
  }
  if (unknownBank.length) {
    issues.push({
      row: null,
      level: "warning",
      code: "BANK_CURRENCY_UNKNOWN",
      message: `Bank accounts posted in ${base} only: ${unknownBank.join(", ")}. If any of them is held in another currency, add the Currency and Foreign Debit / Foreign Credit columns; a foreign-currency account cannot be reconciled later without them`,
    });
  }
  return issues;
}
