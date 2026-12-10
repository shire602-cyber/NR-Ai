// GL posting and the state machine for vendor bills (W3-B: R04-01, R04-02, R04-04, R04-06,
// R04-08, R04-21, R11-04).
//
// Bills live in raw-SQL tables (vendor_bills / bill_line_items / bill_payments, migrations
// 0010/0069/0096). Every journal goes through the ledger kernel (server/ledger) with an
// idempotency key; every status change is ONE conditional UPDATE (transitionRow) inside the same
// ledger transaction as its journal.
//
//   Approval (on bill_date), all amounts converted to the company's base (functional) currency
//   at the bill rate, in integer fils (W5-C: no conversion when the bill is in the base currency):
//     Dr  expense/asset per line (+ its share of non-recoverable VAT)
//     Dr  VAT Receivable (Input VAT 1050)          recoverable VAT
//     Cr  Accounts Payable 2010                     payable to the vendor (less withholding)
//     Cr  Withholding Tax Payable 2070              withholding (off unless entered)
//   Reverse charge / imports additionally self-assess output VAT (both VAT legs posted):
//     Cr  VAT Payable (Output VAT 2020)            full VAT; the vendor is owed the subtotal only
//
// Uncategorised lines post to 5000 General Expenses (created on demand), never 5130 (which the
// seeded chart uses for Loss on Asset Disposal, R11-04).

import { isBillWideReverseCharge, isLegacyBill } from "@shared/bill-line-edit";
import { journalLine, journalMemo } from "@shared/journal-memo";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { storage } from "../storage";
import { ACCOUNT_CODES } from "../constants";
import { createLogger } from "../config/logger";
import { DomainError } from "../errors";
import { findFiledVatPeriod } from "../ledger/vat-lock";
import { findPgError } from "../ledger/tx";
import { allocate, fromFils, mulRate, sumFils, toFils } from "../../shared/money";
import {
  DEFAULT_BASE_CURRENCY,
  defineMachine,
  documentCurrency,
  isForeignCurrency,
  loadBaseCurrency,
  postJournal,
  reverseBySource,
  type LedgerTx,
  type PostJournalLineInput,
} from "../ledger";
import type { Account } from "../../shared/schema";
import { accounts as accountsTable, vendorBills } from "../../shared/schema";
import {
  afterBillPosted,
  lockDocumentProducts,
  planBillStock,
  reverseBillStock,
} from "./inventory/documents";
import { fixedAssetCostAccountIds, syncBillAssets, type BillAssetLine } from "./fixed-assets/index";
import { loadRecoveryRules, resolveRecovery } from "../tax/vat-recovery";
import { companyIsVatRegisteredOn } from "../tax/vat-registration";

const log = createLogger("bill-posting");

export const BILL_JE_SOURCE = "bill";
export const BILL_PAYMENT_JE_SOURCE = "bill_payment";
/**
 * @deprecated W5-C (R14-19): the base currency is per company; use loadBaseCurrency(companyId).
 */
export const BASE_CURRENCY = DEFAULT_BASE_CURRENCY;

/** Fallback expense account for uncategorised bill lines (R11-04: 5000, never 5130). */
export const GENERAL_EXPENSE_CODE = ACCOUNT_CODES.GENERAL_EXPENSE; // "5000"
export const WITHHOLDING_PAYABLE_CODE = "2070";
export const VENDOR_ADVANCES_CODE = "1065";

// ─── State machine ──────────────────────────────────────────────────────────

export const BILL_STATES = [
  "draft",
  "pending",
  "approved",
  "partial",
  "paid",
  "rejected",
  "void",
  // Legacy stored value (pre-W3-B); behaves like "approved". Overdue is derived from due_date.
  "overdue",
] as const;
export type BillState = (typeof BILL_STATES)[number];

export const billMachine = defineMachine<BillState>({
  states: BILL_STATES,
  transitions: {
    draft: ["pending", "void"],
    pending: ["approved", "rejected", "void", "draft"],
    rejected: ["pending", "draft"],
    approved: ["partial", "paid", "void"],
    overdue: ["partial", "paid", "void", "approved"],
    partial: ["paid", "approved"],
    paid: ["partial", "approved"],
  },
});

/** States whose journal is posted (the bill is in A/P). */
export const POSTED_BILL_STATES: readonly BillState[] = ["approved", "overdue", "partial", "paid"];
/** States that accept a payment (R04-01). */
export const PAYABLE_BILL_STATES: readonly BillState[] = ["approved", "overdue", "partial"];
/** States that can still be edited in place (no journal). */
export const EDITABLE_BILL_STATES: readonly BillState[] = ["draft", "pending", "rejected"];

/**
 * The vendor_bills table (shared/schema/purchasing.ts, WQ2 8.8), so status changes go through the
 * kernel's transitionRow (one conditional UPDATE).
 */
export const vendorBillsTable = vendorBills;

// ─── Raw SQL inside a ledger transaction ────────────────────────────────────

/** Build a parameterised drizzle SQL chunk from "$1 … $n" text (pg placeholder style). */
export function rawSql(text: string, params: readonly unknown[] = []): SQL {
  const parts = text.split(/\$(\d+)/);
  const chunks: SQL[] = [];
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 0) {
      if (parts[i]) chunks.push(sql.raw(parts[i]));
    } else {
      chunks.push(sql`${params[Number(parts[i]) - 1]}`);
    }
  }
  return sql.join(chunks, sql.raw(""));
}

/** Run a "$n"-parameterised statement on a ledger transaction and return its rows. */
export async function txRows<T = Record<string, unknown>>(
  tx: LedgerTx,
  text: string,
  params: readonly unknown[] = []
): Promise<T[]> {
  const res = (await tx.execute(rawSql(text, params))) as unknown as { rows?: T[] } | T[];
  return Array.isArray(res) ? res : (res.rows ?? []);
}

// ─── Totals (pure, integer fils) ────────────────────────────────────────────

export interface BillLineCalcInput {
  quantity?: number | null;
  unitPriceFils: number;
  amountFils?: number;
  vatFils?: number;
  vatRate?: number | null; // 0 | 5 (percent)
  supplyType?: string | null;
}

export interface BillLineCalc {
  quantity: number;
  unitPriceFils: number;
  amountFils: number;
  vatRate: 0 | 5;
  vatFils: number;
  supplyType: string;
  reverseCharge: boolean;
}

export interface BillTotalsInput {
  lines: BillLineCalcInput[];
  reverseCharge?: boolean;
  isImport?: boolean;
  importVatFils?: number | null;
  withholdingFils?: number | null;
}

export interface BillTotals {
  lines: BillLineCalc[];
  subtotalFils: number;
  vatFils: number;
  /** Payable to the vendor (subtotal [+ VAT unless reverse charge] − withholding). */
  totalFils: number;
  withholdingFils: number;
  reverseCharge: boolean;
}

const ZERO_VAT_SUPPLY = new Set(["zero_rated", "exempt", "out_of_scope"]);

/**
 * Compute bill totals in integer fils. Reverse-charge bills (and imports) exclude VAT from the
 * total (R04-04); zero-rated / exempt / out-of-scope lines carry no VAT; negative values never
 * reach here (validators reject them).
 */
export function computeBillTotals(input: BillTotalsInput): BillTotals {
  const billRc = isBillWideReverseCharge(input.reverseCharge, input.isImport);
  const lines: BillLineCalc[] = input.lines.map((l, i) => {
    const quantity = l.quantity ?? 1;
    if (!Number.isSafeInteger(l.unitPriceFils) || l.unitPriceFils < 0) {
      throw new DomainError("NEGATIVE_AMOUNT", 400, { line: i }, "Line amounts cannot be negative");
    }
    const amountFils =
      l.amountFils ??
      (l.unitPriceFils === 0 || quantity === 0 ? 0 : mulRate(l.unitPriceFils, quantity));
    let supplyType = l.supplyType || (billRc ? "reverse_charge" : "standard_rated");
    if (billRc && supplyType === "standard_rated") supplyType = "reverse_charge";
    const lineRc = billRc || supplyType === "reverse_charge";
    let vatRate: 0 | 5;
    if (ZERO_VAT_SUPPLY.has(supplyType)) {
      if (l.vatRate === 5) {
        throw new DomainError(
          "VAT_RATE_SUPPLY_MISMATCH",
          400,
          { line: i, supplyType },
          `A ${supplyType.replace(/_/g, "-")} line cannot carry 5% VAT`
        );
      }
      vatRate = 0;
    } else {
      vatRate = l.vatRate === 0 ? 0 : 5;
    }
    const vatFils =
      l.vatFils ?? (vatRate === 5 && amountFils > 0 ? mulRate(amountFils, "0.05") : 0);
    return {
      quantity,
      unitPriceFils: l.unitPriceFils,
      amountFils,
      vatRate,
      vatFils,
      supplyType,
      reverseCharge: lineRc,
    };
  });
  return { lines, ...sumBillTotals({ ...input, lines }) };
}

/** Aggregate already-valued lines, including saved lines whose stored quantity was rounded. */
export function sumBillTotals(
  input: Omit<BillTotalsInput, "lines"> & {
    lines: Pick<BillLineCalc, "amountFils" | "vatFils" | "reverseCharge">[];
  }
): Omit<BillTotals, "lines"> {
  const { lines } = input;
  const billRc = isBillWideReverseCharge(input.reverseCharge, input.isImport);
  const subtotalFils = sumFils(lines.map((l) => l.amountFils));
  let vatFils = sumFils(lines.map((l) => l.vatFils));
  if (input.isImport && input.importVatFils && input.importVatFils > 0) {
    // Box 6: import VAT is the amount on the customs declaration.
    vatFils = input.importVatFils;
  }
  const anyRc = billRc || lines.some((l) => l.reverseCharge);
  const rcVat = billRc
    ? vatFils
    : sumFils(lines.filter((line) => line.reverseCharge).map((line) => line.vatFils));
  const withholdingFils =
    input.withholdingFils && input.withholdingFils > 0 ? input.withholdingFils : 0;
  const gross = subtotalFils + vatFils - rcVat;
  if (withholdingFils > gross) {
    throw new DomainError(
      "WITHHOLDING_EXCEEDS_TOTAL",
      400,
      undefined,
      "Withholding exceeds the bill total"
    );
  }
  return {
    subtotalFils,
    vatFils,
    totalFils: gross - withholdingFils,
    withholdingFils,
    reverseCharge: anyRc,
  };
}

// ─── Account resolution ─────────────────────────────────────────────────────

/** Map bill-pay category strings to chart-of-accounts codes. */
const CATEGORY_ACCOUNT_CODES: Record<string, string> = {
  inventory: ACCOUNT_CODES.INVENTORY,
  stock: ACCOUNT_CODES.INVENTORY,
  goods: ACCOUNT_CODES.INVENTORY,
  equipment: ACCOUNT_CODES.EQUIPMENT,
  rent: "5010",
  salaries: "5020",
  payroll: "5020",
  utilities: "5030",
  telecom: "5040",
  phone: "5040",
  internet: "5040",
  supplies: "5050",
  office: "5050",
  marketing: "5060",
  advertising: "5060",
  professional: "5070",
  legal: "5070",
  audit: "5070",
  insurance: "5070",
  software: "5080",
  travel: "5090",
  fuel: "5090",
  meals: "5090",
  freight: GENERAL_EXPENSE_CODE,
  shipping: GENERAL_EXPENSE_CODE,
};

interface AccountSpec {
  code: string;
  nameEn: string;
  nameAr: string;
  type: "asset" | "liability" | "income" | "expense";
  subType: string;
}

export const ACCOUNT_SPECS: Record<string, AccountSpec> = {
  [GENERAL_EXPENSE_CODE]: {
    code: GENERAL_EXPENSE_CODE,
    nameEn: "General Expenses",
    nameAr: "مصاريف عامة",
    type: "expense",
    subType: "operating_expense",
  },
  [WITHHOLDING_PAYABLE_CODE]: {
    code: WITHHOLDING_PAYABLE_CODE,
    nameEn: "Withholding Tax Payable",
    nameAr: "ضريبة الاستقطاع المستحقة",
    type: "liability",
    subType: "current_liability",
  },
  [VENDOR_ADVANCES_CODE]: {
    code: VENDOR_ADVANCES_CODE,
    nameEn: "Advances to Suppliers",
    nameAr: "دفعات مقدمة للموردين",
    type: "asset",
    subType: "other_current_asset",
  },
  [ACCOUNT_CODES.FX_GAIN]: {
    code: ACCOUNT_CODES.FX_GAIN,
    nameEn: "Foreign Exchange Gain",
    nameAr: "أرباح فروق العملة",
    type: "income",
    subType: "other_income",
  },
  [ACCOUNT_CODES.FX_LOSS]: {
    code: ACCOUNT_CODES.FX_LOSS,
    nameEn: "Foreign Exchange Loss",
    nameAr: "خسائر فروق العملة",
    type: "expense",
    subType: "other_expense",
  },
};

const usable = (a: Account | undefined): a is Account =>
  !!a && a.isActive !== false && a.isArchived !== true;

/** Chart of accounts, read on the caller's transaction when given (never the pool then). */
export async function loadCompanyAccounts(companyId: string, tx?: LedgerTx): Promise<Account[]> {
  if (!tx) return storage.getAccountsByCompanyId(companyId);
  return tx.select().from(accountsTable).where(eq(accountsTable.companyId, companyId));
}

/** Find an active account by code, creating the standard one when the chart lacks it. */
export async function ensureAccountByCode(
  companyId: string,
  code: string,
  tx?: LedgerTx
): Promise<Account> {
  const accounts = await loadCompanyAccounts(companyId, tx);
  const existing = accounts.find((a) => a.code === code);
  if (existing) {
    // accounts is UNIQUE (company_id, code): an archived or inactive row would collide with a
    // fresh insert, so say so instead of failing with a unique violation.
    if (!usable(existing)) {
      throw new DomainError("ACCOUNT_INACTIVE", 422, { code }, `Account ${code} is inactive`);
    }
    return existing;
  }
  const spec = ACCOUNT_SPECS[code];
  if (!spec)
    throw new DomainError("ACCOUNT_NOT_FOUND", 422, { code }, `Account ${code} is missing`);
  const values = {
    companyId,
    code: spec.code,
    nameEn: spec.nameEn,
    nameAr: spec.nameAr,
    description: "Created by vendor bill posting (W3-B)",
    type: spec.type,
    subType: spec.subType,
    isVatAccount: false,
    vatType: null,
    isSystemAccount: false,
  } as Parameters<typeof storage.createAccount>[0];
  if (!tx) {
    // No transaction to read through: two first uses race on UNIQUE (company_id, code). The
    // loser's insert fails with 23505, so re-read the winner's row (never a 500).
    try {
      return await storage.createAccount(values);
    } catch (err) {
      if (!findPgError(err, "23505")) throw err;
      const again = (await storage.getAccountsByCompanyId(companyId)).find((a) => a.code === code);
      if (!again) {
        throw new DomainError("ACCOUNT_NOT_FOUND", 422, { code }, `Account ${code} is missing`);
      }
      if (!usable(again)) {
        throw new DomainError("ACCOUNT_INACTIVE", 422, { code }, `Account ${code} is inactive`);
      }
      return again;
    }
  }
  // Concurrent postings on a chart without this account race on UNIQUE (company_id, code): the
  // loser inserts nothing and reads the winner's row (same pattern as inventory/store.ts).
  const [created] = await tx
    .insert(accountsTable)
    .values(values)
    .onConflictDoNothing({ target: [accountsTable.companyId, accountsTable.code] })
    .returning();
  if (created) return created;
  const [again] = await tx
    .select()
    .from(accountsTable)
    .where(and(eq(accountsTable.companyId, companyId), eq(accountsTable.code, code)))
    .limit(1);
  if (!usable(again)) {
    throw new DomainError("ACCOUNT_INACTIVE", 422, { code }, `Account ${code} is inactive`);
  }
  return again;
}

export async function requireApAccount(companyId: string, tx?: LedgerTx): Promise<Account> {
  const accounts = await loadCompanyAccounts(companyId, tx);
  const ap = accounts.find((a) => a.code === ACCOUNT_CODES.AP && a.type === "liability");
  if (!usable(ap)) {
    throw new DomainError(
      "AP_ACCOUNT_MISSING",
      422,
      undefined,
      "Accounts Payable account (2010) not found in chart of accounts"
    );
  }
  return ap;
}

// ─── Bill rows ──────────────────────────────────────────────────────────────

export interface BillRow {
  id: string;
  company_id: string;
  vendor_id?: string | null;
  vendor_name: string;
  bill_number: string | null;
  bill_date: string | Date;
  due_date?: string | Date | null;
  currency?: string | null;
  subtotal: string | number;
  vat_amount: string | number;
  total_amount: string | number;
  amount_paid?: string | number | null;
  reverse_charge: boolean;
  is_import?: boolean | null;
  import_vat_amount?: string | number | null;
  exchange_rate?: string | number | null;
  recoverable_vat_percent?: string | number | null;
  withholding_amount?: string | number | null;
  category?: string | null;
  status?: string | null;
  revision?: number | null;
  created_by?: string | null;
}

export interface BillLineRow {
  description: string;
  amount: string | number;
  vat_amount?: string | number | null;
  account_id: string | null;
  reverse_charge?: boolean | null;
  vat_supply_type?: string | null;
}

export const filsOf = (v: string | number | null | undefined): number =>
  v === null || v === undefined || v === "" ? 0 : toFils(String(v), { rounding: "halfUp" });

/** Bill rate (company base per 1 bill unit); "1" when the bill is in the base currency. */
export function rateTextOf(
  bill: {
    exchange_rate?: string | number | null;
    currency?: string | null;
  },
  baseCurrency: string
): string {
  const cur = documentCurrency(bill.currency, baseCurrency);
  if (cur === baseCurrency) return "1";
  const n = Number(bill.exchange_rate);
  return n > 0 ? String(bill.exchange_rate) : "1";
}

export function isForeign(bill: { currency?: string | null }, baseCurrency: string): boolean {
  return isForeignCurrency(bill.currency, baseCurrency);
}

/** Convert document-currency fils to base-currency fils at `rate` (identity in the base). */
export function toBase(fils: number, rate: string, foreign: boolean): number {
  if (!foreign || fils === 0) return fils;
  return mulRate(fils, rate);
}

/**
 * The reference a bill carries in journal memos and line descriptions: the supplier's bill number,
 * or the bill date when none was entered. Never a fragment of the internal id (X6b).
 */
export function billReference(bill: {
  bill_number?: string | null;
  bill_date: string | Date;
}): string {
  return bill.bill_number?.trim() || isoDateOf(bill.bill_date);
}

export function isoDateOf(value: string | Date): string {
  if (value instanceof Date) return value.toISOString().slice(0, 10);
  const s = String(value);
  return /^\d{4}-\d{2}-\d{2}/.test(s) ? s.slice(0, 10) : new Date(s).toISOString().slice(0, 10);
}

export async function legacyBillEditError(tx: LedgerTx, companyId: string, billDate: string) {
  if (await findFiledVatPeriod(tx, companyId, billDate)) {
    return new DomainError(
      "LEGACY_BILL_IN_FILED_RETURN",
      409,
      undefined,
      "Record the correction as an adjustment in an open VAT period, or ask your accountant. This bill is in a VAT return that’s already been submitted, so it can’t be edited."
    );
  }
  return new DomainError(
    "LEGACY_BILL_RECLASSIFY_REQUIRED",
    409,
    undefined,
    "Enter a new bill with the correct VAT, then record a debit note for this one. This older bill doesn’t have enough VAT detail to edit safely. Need a hand? Contact support."
  );
}

async function resolveLineAccount(
  accounts: Account[],
  companyId: string,
  line: BillLineRow,
  category: string | null,
  vendorDefaultAccountId: string | null,
  tx?: LedgerTx
): Promise<string> {
  if (line.account_id) {
    const explicit = accounts.find((a) => a.id === line.account_id);
    if (usable(explicit)) return explicit.id;
    throw new DomainError("ACCOUNT_NOT_FOUND", 422, { accountId: line.account_id });
  }
  const code = category ? CATEGORY_ACCOUNT_CODES[category.toLowerCase().trim()] : undefined;
  if (code) {
    const mapped = accounts.find((a) => a.code === code && usable(a));
    if (mapped) return mapped.id;
  }
  if (vendorDefaultAccountId) {
    const v = accounts.find((a) => a.id === vendorDefaultAccountId);
    if (usable(v)) return v.id;
  }
  return (await ensureAccountByCode(companyId, GENERAL_EXPENSE_CODE, tx)).id;
}

export interface BillJournalPlan {
  lines: PostJournalLineInput[];
  apCreditFils: number;
  memo: string;
  memoKey?: string;
  memoParams?: Record<string, string>;
  date: string;
  /** W4-B inventory hook: bill-line index behind each planned line (null for VAT / A/P). */
  lineSources?: Array<number | null>;
  /** W4-B inventory hook: the bill lines the plan was built from, in order. */
  lineItems?: Array<{ description: string; amount: string | number }>;
  /** Input VAT (base fils) debited to 1050. */
  recoverableVatFils?: number;
  /** R05-28: true when a vat-recovery rule blocked part of the VAT at the default 100%. */
  recoveryRulesApplied?: boolean;
}

/**
 * Build the balanced journal lines for an approved bill (base currency, integer fils). Pure apart from
 * account lookups / on-demand account creation. Approve and revise both plan inside their ledger
 * tx, after the bill row lock, and pass `tx`, so every lookup reads through it.
 */
export async function planBillJournal(
  bill: BillRow,
  lineItems: BillLineRow[],
  opts: { vendorDefaultAccountId?: string | null } = {},
  /** Pass the caller's ledger tx so every read goes through it (never a second pool connection). */
  tx?: LedgerTx
): Promise<BillJournalPlan> {
  const companyId = bill.company_id;
  const ap = await requireApAccount(companyId, tx);
  const accounts = await loadCompanyAccounts(companyId, tx);
  const baseCurrency = await loadBaseCurrency(companyId, tx);
  const foreign = isForeign(bill, baseCurrency);
  const rate = rateTextOf(bill, baseCurrency);
  const currency = documentCurrency(bill.currency, baseCurrency);
  const billRef = billReference(bill);

  const nets = lineItems.map((l) => filsOf(l.amount));
  if (nets.some((n) => n < 0)) throw new DomainError("NEGATIVE_AMOUNT", 400);
  const vatDoc = filsOf(bill.vat_amount);
  const whtDoc = filsOf(bill.withholding_amount);
  const netBase = nets.map((n) => toBase(n, rate, foreign));
  const vatRegistered = await companyIsVatRegisteredOn(companyId, bill.bill_date, tx);
  // E3 (J2-r3): a company that is not VAT registered does not self-account reverse-charge VAT
  // (it is not charged at all) and cannot recover the VAT a supplier charged: that VAT is part
  // of the line's cost, nothing goes to Input VAT 1050.
  const valuedLines = lineItems.map((line) => ({ ...line, vatFils: filsOf(line.vat_amount) }));
  const legacy = isLegacyBill(vatDoc, valuedLines, {
    isImport: bill.is_import,
    reverseCharge: bill.reverse_charge,
    declaredVatFils: filsOf(bill.import_vat_amount),
  });
  const rcVatDoc = isBillWideReverseCharge(bill.reverse_charge, bill.is_import)
    ? vatDoc
    : sumFils(
        valuedLines
          .filter(
            (line) => line.reverse_charge || (!legacy && line.vat_supply_type === "reverse_charge")
          )
          .map((line) => line.vatFils)
      );
  let rcVatBase = toBase(rcVatDoc, rate, foreign);
  const vatBase = vatRegistered
    ? toBase(vatDoc, rate, foreign)
    : Math.max(0, toBase(vatDoc, rate, foreign) - rcVatBase);
  if (!vatRegistered) rcVatBase = 0;
  const pct = vatRegistered ? Number(bill.recoverable_vat_percent ?? 100) : 0;
  const lineAccountIds: string[] = [];
  for (const item of lineItems) {
    lineAccountIds.push(
      await resolveLineAccount(
        accounts,
        companyId,
        item,
        bill.category ?? null,
        opts.vendorDefaultAccountId ?? null,
        tx
      )
    );
  }
  let recoverableBase: number;
  let shares: number[];
  let rulesApplied = false;
  if (pct < 100 || vatBase === 0) {
    // An explicit bill-level percentage (partial-exemption / apportionment) wins.
    recoverableBase = vatBase === 0 ? 0 : pct <= 0 ? 0 : mulRate(vatBase, String(pct / 100));
    const nonRecoverableBase = vatBase - recoverableBase;
    shares =
      nonRecoverableBase > 0
        ? allocate(nonRecoverableBase, netBase.some((n) => n > 0) ? netBase : netBase.map(() => 1))
        : netBase.map(() => 0);
  } else {
    // R05-28: at the default 100%, the vat-recovery category rules (entertainment, personal-use
    // vehicles, company rules) block input VAT per line; the blocked part joins the line's cost.
    const rules = await loadRecoveryRules(companyId, tx);
    const lineVat = lineItems.map((l) => filsOf(l.vat_amount));
    const weights = lineVat.some((v) => v > 0)
      ? lineVat
      : netBase.some((n) => n > 0)
        ? netBase
        : netBase.map(() => 1);
    const vatShares = allocate(vatBase, weights);
    shares = vatShares.map((share, i) => {
      if (share === 0) return 0;
      const account = accounts.find((a) => a.id === lineAccountIds[i]);
      const rule = resolveRecovery(
        {
          category: bill.category ?? null,
          accountId: lineAccountIds[i],
          accountCode: account?.code ?? null,
          accountName: account?.nameEn ?? null,
        },
        rules
      );
      if (rule.percent >= 100) return 0;
      rulesApplied = true;
      const recoverable = rule.percent <= 0 ? 0 : mulRate(share, String(rule.percent / 100));
      return share - recoverable;
    });
    recoverableBase = vatBase - sumFils(shares);
  }

  const lines: PostJournalLineInput[] = [];
  const lineSources: Array<number | null> = [];
  for (let i = 0; i < lineItems.length; i++) {
    const debitFils = netBase[i] + shares[i];
    if (debitFils === 0) continue;
    lineSources.push(i);
    const accountId = lineAccountIds[i];
    lines.push({
      accountId,
      debitFils,
      ...journalLine("billLine", { ref: billRef, text: lineItems[i].description }, 255),
    });
  }

  if (recoverableBase > 0) {
    const inputVat =
      accounts.find(
        (a) =>
          a.isVatAccount && a.vatType === "input" && a.code === ACCOUNT_CODES.VAT_INPUT && usable(a)
      ) ?? accounts.find((a) => a.isVatAccount && a.vatType === "input" && usable(a));
    if (!inputVat) {
      throw new DomainError(
        "VAT_ACCOUNTS_MISSING",
        422,
        undefined,
        "Input VAT account (1050) is missing"
      );
    }
    lines.push({
      accountId: inputVat.id,
      debitFils: recoverableBase,
      systemVat: true,
      ...journalLine("billInputVat", { ref: billRef }),
    });
  }

  const totalDebit = sumFils(lines.map((l) => l.debitFils ?? 0));
  if (rcVatBase > 0) {
    const outputVat =
      accounts.find(
        (a) =>
          a.isVatAccount &&
          a.vatType === "output" &&
          a.code === ACCOUNT_CODES.VAT_OUTPUT &&
          usable(a)
      ) ?? accounts.find((a) => a.isVatAccount && a.vatType === "output" && usable(a));
    if (!outputVat) {
      throw new DomainError(
        "VAT_ACCOUNTS_MISSING",
        422,
        undefined,
        "Reverse-charge posting requires the Output VAT account (2020)"
      );
    }
    lines.push({
      accountId: outputVat.id,
      creditFils: rcVatBase,
      systemVat: true,
      ...journalLine("billReverseChargeVat", { ref: billRef }),
    });
  }
  const whtBase = toBase(whtDoc, rate, foreign);
  if (whtBase > 0) {
    const wht = await ensureAccountByCode(companyId, WITHHOLDING_PAYABLE_CODE, tx);
    lines.push({
      accountId: wht.id,
      creditFils: whtBase,
      ...journalLine("billWithholding", { ref: billRef }),
    });
  }
  const apCreditFils = totalDebit - rcVatBase - whtBase;
  if (apCreditFils <= 0) {
    throw new DomainError(
      "BILL_ZERO_TOTAL",
      422,
      undefined,
      "A bill with a zero total cannot be posted"
    );
  }
  while (lineSources.length < lines.length) lineSources.push(null);
  lines.push({
    accountId: ap.id,
    creditFils: apCreditFils,
    controlLeg: "payables",
    ...journalLine("billPayable", { party: bill.vendor_name, ref: billRef }, 255),
    ...(foreign
      ? {
          foreignCurrency: currency,
          foreignCredit: fromFils(filsOf(bill.total_amount)),
          exchangeRate: rate,
        }
      : {}),
  });
  return {
    lines,
    apCreditFils,
    ...journalMemo("vendorBill", { ref: billRef, party: bill.vendor_name }),
    date: isoDateOf(bill.bill_date),
    lineSources: [...lineSources, null],
    lineItems: lineItems.map((l) => ({ description: l.description, amount: l.amount })),
    recoverableVatFils: recoverableBase,
    // T-1069: VAT left in the cost because the company was not registered on the bill date has
    // recoverable base 0 on the posted bill, so a later (or backdated) registration cannot make
    // VAT 201 claim input VAT the ledger never held. T-1091: this includes the supplier-VAT lines
    // of a bill that also has reverse-charge lines; a bill that is all reverse charge keeps its own path.
    recoveryRulesApplied: rulesApplied || (!vatRegistered && rcVatDoc < vatDoc),
  };
}

/** A2 (H9): the planned bill lines debited to a fixed-asset cost account (not stock items). */
async function billAssetLines(
  tx: LedgerTx,
  bill: BillRow,
  plan: BillJournalPlan
): Promise<BillAssetLine[]> {
  const sources = plan.lineSources ?? [];
  const items = plan.lineItems ?? [];
  if (!sources.some((s) => s !== null)) return [];
  const faAccounts = await fixedAssetCostAccountIds(tx, bill.company_id);
  if (faAccounts.size === 0) return [];
  const rows = await txRows<{
    id: string;
    description: string;
    amount: string;
    product_id: string | null;
  }>(
    tx,
    `SELECT id, description, amount::text AS amount, product_id FROM bill_line_items
      WHERE bill_id = $1 ORDER BY created_at, id`,
    [bill.id]
  );
  const used = new Set<string>();
  const out: BillAssetLine[] = [];
  plan.lines.forEach((line, i) => {
    const src = sources[i];
    if (src === null || src === undefined || !line.debitFils) return;
    if (!faAccounts.has(line.accountId)) return;
    const item = items[src];
    const row = rows.find(
      (r) =>
        !used.has(r.id) &&
        r.description === item?.description &&
        filsOf(r.amount) === filsOf(item?.amount)
    );
    if (row) used.add(row.id);
    if (row?.product_id) return;
    out.push({
      billLineId: row?.id ?? null,
      accountId: line.accountId,
      description: item?.description ?? `Bill ${bill.bill_number ?? ""}`.trim(),
      costFils: line.debitFils,
    });
  });
  return out;
}

/** Post the bill's A/P journal inside `tx`. Idempotent per bill revision. */
export async function postBillJournal(
  tx: LedgerTx,
  bill: BillRow,
  plan: BillJournalPlan,
  actorId: string
) {
  // W4-B (R10-01, R10-02, R10-11): stock-item lines debit inventory (or clear GRNI) and move stock;
  // every line carries its bill line's cost centre. Same transaction as the A/P journal.
  const stock = await planBillStock(tx, {
    bill,
    date: plan.date,
    lines: plan.lines,
    lineSources: plan.lineSources ?? plan.lines.map(() => null),
    lineItems: plan.lineItems ?? [],
    actorId,
  });
  const result = await postJournal(
    {
      companyId: bill.company_id,
      date: plan.date,
      memo: plan.memo,
      memoKey: plan.memoKey ?? null,
      memoParams: plan.memoParams ?? null,
      status: "posted",
      source: BILL_JE_SOURCE,
      sourceId: bill.id,
      idempotencyKey: `bill:${bill.id}:r${bill.revision ?? 0}`,
      reference: bill.bill_number ?? null,
      allowFutureDate: true,
      lines: stock.lines,
    },
    { actorId, tx }
  );
  await afterBillPosted(tx, stock.movementIds, result.entry.id);
  // A2 (H9): lines capitalised to a fixed-asset account open (or re-link) draft register entries.
  if (!result.replayed) {
    await syncBillAssets(tx, {
      companyId: bill.company_id,
      billId: bill.id,
      billNumber: bill.bill_number,
      date: plan.date,
      entryId: result.entry.id,
      lines: await billAssetLines(tx, bill, plan),
      actorId,
    });
  }
  // R05-28: the VAT engine reads the rule-blocked recoverable amount so Box 9/10 ties to 1050.
  if (!result.replayed) {
    await txRows(tx, `UPDATE vendor_bills SET recoverable_vat_base = $2 WHERE id = $1`, [
      bill.id,
      plan.recoveryRulesApplied ? fromFils(plan.recoverableVatFils ?? 0) : null,
    ]);
  }
  log.info({ billId: bill.id, entryId: result.entry.id, replayed: result.replayed }, "Bill posted");
  return result;
}

/**
 * T-1073: a live (not voided) supplier debit note on the bill already reversed part of its
 * expense, VAT and A/P. Voiding or revising the bill under it would reverse the same amounts a
 * second time, so the note is voided first. Runs under the bill's row lock (reverseBillJournal calls it, so void, revise and an import rollback all get it).
 */
export async function assertNoLiveDebitNotes(tx: LedgerTx, billId: string, companyId: string) {
  const notes = await txRows(
    tx,
    `SELECT 1 FROM vendor_debit_notes WHERE bill_id = $1 AND company_id = $2 AND status <> 'void' LIMIT 1`,
    [billId, companyId]
  );
  if (notes.length) {
    throw new DomainError(
      "DEBIT_NOTE_ON_BILL",
      409,
      undefined,
      "This bill has a supplier debit note. Void the debit note first"
    );
  }
}

/** Reverse (or void) every posted journal of the bill, inside `tx`. */
export async function reverseBillJournal(
  tx: LedgerTx,
  bill: Pick<BillRow, "id" | "company_id">,
  actorId: string,
  opts: {
    void?: boolean;
    reason?: string | null;
    /**
     * Approved revision: product ids the bill will be re-posted with, locked together with the
     * old movements' products. `null` = the bill's current line products (lines unchanged);
     * omitted = no extra products (void).
     */
    revisionProductIds?: string[] | null;
  } = {}
) {
  await assertNoLiveDebitNotes(tx, bill.id, bill.company_id);
  let extraProductIds: string[] = [];
  if (opts.revisionProductIds === null) {
    const rows = await txRows<{ product_id: string | null }>(
      tx,
      `SELECT product_id FROM bill_line_items WHERE bill_id = $1 AND product_id IS NOT NULL`,
      [bill.id]
    );
    extraProductIds = rows.map((r) => r.product_id).filter((id): id is string => !!id);
  } else if (opts.revisionProductIds) {
    extraProductIds = opts.revisionProductIds;
  }
  // Products (id order) before the journal-number lock that reverseBySource takes: a stocktake
  // holds product locks while it asks for that lock, so the reverse order can deadlock.
  await lockDocumentProducts(tx, {
    companyId: bill.company_id,
    sourceType: "bill",
    sourceId: bill.id,
    productIds: extraProductIds,
  });
  const reversals = await reverseBySource(
    bill.company_id,
    BILL_JE_SOURCE,
    bill.id,
    { void: opts.void, reason: opts.reason ?? null, source: "bill_reversal", sourceId: bill.id },
    { actorId, tx }
  );
  // W4-B: take the bill's stock back (mirrored inventory value; any drift trued up to COGS).
  await reverseBillStock(tx, bill, actorId);
  // A2 (H9): a void releases the bill's draft register entries (a revision re-links them).
  if (opts.void) {
    await syncBillAssets(tx, {
      companyId: bill.company_id,
      billId: bill.id,
      billNumber: null,
      date: "",
      entryId: null,
      lines: [],
      actorId,
    });
  }
  return reversals;
}

/** A/P credit (fils) of the bill's current, unreversed posted journal. */
export async function currentBillApCreditFils(
  tx: LedgerTx,
  companyId: string,
  billId: string
): Promise<number> {
  const rows = await txRows<{ fils: string | null }>(
    tx,
    `SELECT COALESCE(SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100)), 0)::bigint AS fils
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.source = 'bill' AND je.source_id = $2
        AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
        AND a.code = '2010'`,
    [companyId, billId]
  );
  return Number(rows[0]?.fils ?? 0);
}

/** True when a posted, unreversed journal exists for the bill. */
export async function billHasPostedJournal(tx: LedgerTx, companyId: string, billId: string) {
  const rows = await txRows(
    tx,
    `SELECT 1 FROM journal_entries WHERE company_id = $1 AND source = 'bill' AND source_id = $2
        AND status = 'posted' AND reversed_by_entry_id IS NULL AND entry_kind <> 'reversal' LIMIT 1`,
    [companyId, billId]
  );
  return rows.length > 0;
}
