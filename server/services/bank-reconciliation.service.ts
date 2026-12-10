/**
 * Bank reconciliation service (W3-C). The ONE place that changes the reconciliation state of a
 * bank line and the ledger effect that goes with it.
 *
 *   applyMatch(...)        manual match, suggestions, auto-reconcile apply and rules
 *   unmatchTransaction(...) reverses exactly what the match created (R06-02)
 *
 * Targets (R06-03, R06-05, R06-13, R06-21):
 *   invoice  -> resolve("invoices.recordPayment") / unmatch resolve("invoices.reversePayment")
 *               (W3-A invoice-payment.service): Dr bank / Cr AR, invoice paid or partial
 *   bill     -> resolve("bills.recordPayment") / unmatch resolve("bills.reversePayment")
 *               (W3-B bill-payment.service); a missing service is a 503 SERVICE_UNAVAILABLE
 *   journal  -> link only when the entry has a line on THIS bank GL account for the same amount
 *               and direction (a revenue/AR entry never qualifies)
 *   receipt  -> link the receipt's posted entry under the same cash-side rule
 *   transfer -> one entry between the two bank GL accounts (optionally clearing the counterpart line)
 *   entry    -> a new entry through server/ledger (VAT split, bank fee, FX difference lines)
 *   rule     -> an entry from a reconciliation rule (posted, or a draft for review)
 *
 * Every apply locks the bank row (FOR UPDATE), requires is_reconciled = false, checks the period
 * lock, validates the target belongs to the company (404 otherwise) and records allocations in
 * bank_transaction_matches with an idempotency key. Journals are written only via server/ledger.
 */
import { journalLine, journalMemo } from "@shared/journal-memo";
import Decimal from "decimal.js";
import { randomUUID } from "node:crypto";
import type { Request } from "express";
import { and, asc, desc, eq, inArray, isNotNull, isNull, lt, ne, or, sql } from "drizzle-orm";
import { db, pool } from "../db";
import { DomainError } from "../errors";
import { storage } from "../storage";
import {
  deleteDraft,
  postJournal,
  postDraft,
  reverseBySource,
  reverseEntry,
  withLedgerTx,
} from "../ledger";
import type { LedgerTx, PostJournalLineInput } from "../ledger";
import { assertPeriodNotLocked } from "./period-lock.service";
import { controlAccountsAmong } from "../ledger/control-accounts";
import { has, resolve } from "../platform/service-registry";
import { createLogger } from "../config/logger";
import { hasFirstActionEvent, recordFirstActionSafe } from "./growth/activation-ledger";
import { uaeToday } from "../../shared/uae-date";
import { ACCOUNT_CODES } from "../constants";
import { fromFils, mulRate, toFils, tryToFils } from "../../shared/money";
import { FX_REVALUATION_SOURCES } from "../reporting/ifrs-adjustments";
import { OPENING_ENTRY_SQL } from "../reporting/ledger-query";
import { baseAmountHalfUp } from "./invoice-lifecycle";
import {
  accounts as accountsTable,
  companies,
  bankAccounts,
  bankImportBatches,
  bankTransactionMatches,
  bankTransactions,
  billPayments,
  vendorBills,
  invoicePayments,
  invoices,
  journalEntries,
  journalLines,
  receipts,
  reconciliationRules,
  type Account,
  type BankAccount,
  type BankTransaction,
  type BankTransactionMatch,
  type ReconciliationRule,
} from "../../shared/schema";
import { type VatTreatment } from "../../shared/validators/banking";
import { compileRule, type CompiledRule } from "../../shared/validators/safe-regex";
import type {
  ReverseInvoicePaymentInput,
  ReverseInvoicePaymentService,
} from "./invoice-payment.service";
import {
  PAYMENT_REVERSAL_METHOD,
  localDateOnOrBeforeSql,
  receivableOpenSql,
} from "../reporting/settlement";

const log = createLogger("bank-reconciliation");

// ─── Small helpers ─────────────────────────────────────────────────────────

/** DB money (number, 2dp) -> integer fils. */
export function dbFils(value: number | string | null | undefined): number {
  if (value === null || value === undefined || value === "") return 0;
  return toFils(typeof value === "number" ? value : String(value), { rounding: "halfUp" });
}

function isoDate(d: Date | string): string {
  if (typeof d === "string") return d.slice(0, 10);
  return d.toISOString().slice(0, 10);
}

/**
 * T-532: a statement line dated after tomorrow (Dubai) is almost certainly a typo. Recording a
 * payment on it would mark the document paid while as-of-today aging and cash still show it open
 * (settlement filters payment_date <= asOf). Same cap as zDateIn({ maxDaysAhead: 1 }).
 */
function assertBankLineDateNotInFuture(txn: BankTransaction): void {
  const today = uaeToday();
  const latest = new Date(`${today}T00:00:00.000Z`);
  latest.setUTCDate(latest.getUTCDate() + 1);
  const transactionDate = isoDate(txn.transactionDate);
  if (transactionDate > latest.toISOString().slice(0, 10)) {
    throw new DomainError(
      "BANK_LINE_DATE_IN_FUTURE",
      422,
      { transactionDate, today },
      `The statement line is dated ${transactionDate}, which is in the future. Correct the line date before matching it to a payment.`
    );
  }
}

function notFound(code: string, message?: string): DomainError {
  return new DomainError(code, 404, undefined, message);
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** An error safe to show to a user: never raw SQL (R06-16). */
export function publicErrorMessage(err: unknown): { code: string; message: string } {
  if (err instanceof DomainError) return { code: err.code ?? "ERROR", message: err.message };
  const e = err as { code?: unknown; message?: unknown; statusCode?: unknown };
  if (typeof e?.code === "string" && /^[A-Z][A-Z_]+$/.test(e.code)) {
    const msg =
      typeof e.message === "string" && !/select |insert |update |delete /i.test(e.message);
    return { code: e.code, message: msg ? String(e.message) : "The match could not be applied" };
  }
  return { code: "MATCH_FAILED", message: "The match could not be applied" };
}

/** Map a legacy coded error (recordInvoicePayment) onto a DomainError with a 4xx status. */
function asDomainError(err: unknown): unknown {
  if (err instanceof DomainError) return err;
  const e = err as { code?: unknown; message?: unknown; details?: unknown };
  const code = typeof e?.code === "string" ? e.code : "";
  const status: Record<string, number> = {
    INVOICE_NOT_FOUND: 404,
    INVOICE_COMPANY_MISMATCH: 404,
    INVOICE_TERMINAL: 409,
    CURRENCY_MISMATCH: 422,
    OVERPAYMENT: 422,
    PAYMENT_EXCEEDS_BALANCE: 422,
    BILL_NOT_FOUND: 404,
  };
  if (status[code])
    return new DomainError(
      code === "INVOICE_COMPANY_MISMATCH" ? "INVOICE_NOT_FOUND" : code,
      status[code],
      e.details,
      typeof e.message === "string" ? e.message : undefined
    );
  return err;
}

// ─── Bank accounts and GL resolution (R06-01) ──────────────────────────────

export interface ResolvedBank {
  bankAccount: BankAccount | null;
  glAccountId: string;
  glAccount: Account;
  currency: string;
  baseCurrency: string;
}

/** Next free code in the 1021..1029 series (then 1020-NN). */
async function nextBankGlCode(companyId: string): Promise<string> {
  const rows: Array<{ code: string }> = await db
    .select({ code: accountsTable.code })
    .from(accountsTable)
    .where(eq(accountsTable.companyId, companyId));
  const taken = new Set(rows.map((r) => r.code));
  for (let n = 1021; n <= 1029; n++) if (!taken.has(String(n))) return String(n);
  for (let n = 10; n < 1000; n++) {
    const code = `1020-${String(n).padStart(2, "0")}`;
    if (!taken.has(code)) return code;
  }
  throw new DomainError("BANK_GL_CODE_EXHAUSTED", 409);
}

/**
 * X5 (J1 D1): a dedicated bank GL account sits under the generic "1020 Bank Accounts" account,
 * which then becomes a header the kernel refuses to post to, so no payment can land on an
 * account the bank statement cannot match. 1020 is only adopted as the header while it is
 * unused (no bank account links to it and it carries no journal lines); otherwise the new
 * account stays top-level and the defaults alone route payments to the real bank account.
 */
async function bankHeaderParentId(companyId: string): Promise<string | null> {
  const { rows } = await pool.query(
    `SELECT a.id FROM accounts a
      WHERE a.company_id = $1 AND a.code = '1020' AND a.type = 'asset'
        AND a.is_active = true AND a.is_archived = false
        AND NOT EXISTS (SELECT 1 FROM bank_accounts ba WHERE ba.gl_account_id = a.id)
        AND NOT EXISTS (SELECT 1 FROM journal_lines jl WHERE jl.account_id = a.id)
      LIMIT 1`,
    [companyId]
  );
  return (rows[0]?.id as string | undefined) ?? null;
}

/**
 * GL account names for a managed bank account. A name that already starts with "Bank" / "بنك"
 * ("Bank - Emirates NBD", "Bank of Sharjah") is kept as typed instead of becoming "Bank - Bank - …".
 */
export function bankGlAccountNames(name: string): { nameEn: string; nameAr: string } {
  const clean = name.trim();
  const hasBankWord = /^bank\b/i.test(clean) || /^بنك(?![\u0621-\u064A])/.test(clean);
  return {
    nameEn: (hasBankWord ? clean : `Bank - ${clean}`).slice(0, 200),
    nameAr: (hasBankWord ? clean : `بنك - ${clean}`).slice(0, 200),
  };
}

/** Create a dedicated GL account (asset, sub_type bank) for a managed bank account. */
export async function createBankGlAccount(
  companyId: string,
  input: { nameEn: string; currency: string }
): Promise<Account> {
  const code = await nextBankGlCode(companyId);
  const parentId = await bankHeaderParentId(companyId);
  return storage.createAccount({
    companyId,
    code,
    parentId,
    ...bankGlAccountNames(input.nameEn),
    description: `GL account for bank account ${input.nameEn} (${input.currency})`,
    type: "asset",
    subType: "bank",
    isVatAccount: false,
    vatType: null,
    isSystemAccount: false,
    isActive: true,
  });
}

/** A GL account a bank account may link to: same company, active asset with sub_type bank/cash. */
export async function assertLinkableGlAccount(
  companyId: string,
  glAccountId: string
): Promise<Account> {
  const account = await storage.getAccount(glAccountId, companyId);
  if (!account) throw notFound("GL_ACCOUNT_NOT_FOUND", "GL account not found");
  if (!account.isActive || account.isArchived)
    throw new DomainError("GL_ACCOUNT_INACTIVE", 422, undefined, "GL account is inactive");
  if (account.type !== "asset" || !["bank", "cash"].includes(account.subType ?? "")) {
    throw new DomainError(
      "GL_ACCOUNT_NOT_BANK",
      422,
      { type: account.type, subType: account.subType },
      "A bank account must link to an asset GL account with sub-type bank or cash"
    );
  }
  // D2 (N8): a control account (1040 receivables, 1050 input VAT, 1070 stock, ...) is never a
  // bank account, whatever its sub-type says: bank lines posted to it would bypass its sub-ledger.
  const [control] = await controlAccountsAmong(companyId, [account.id]);
  if (control) {
    throw new DomainError(
      "GL_ACCOUNT_NOT_BANK",
      422,
      { type: account.type, subType: account.subType, controlLedger: control.ledger },
      `${account.code} is a control account (${control.ledger}); link the bank account to a bank or cash GL account`
    );
  }
  return account;
}

/** Re-point unreconciled lines of a bank account at its current GL link. */
export async function syncUnreconciledGlLink(
  companyId: string,
  bankAccountId: string,
  glAccountId: string
): Promise<number> {
  const rows: Array<{ id: string }> = await db
    .update(bankTransactions)
    .set({ bankAccountId: glAccountId })
    .where(
      and(
        eq(bankTransactions.companyId, companyId),
        eq(bankTransactions.bankStatementAccountId, bankAccountId),
        eq(bankTransactions.isReconciled, false)
      )
    )
    .returning({ id: bankTransactions.id });
  return rows.length;
}

async function companyBaseCurrency(companyId: string): Promise<string> {
  const company = await storage.getCompany(companyId);
  return (company as { baseCurrency?: string | null } | undefined)?.baseCurrency || "AED";
}

/**
 * The GL account of a bank line, resolved NOW from its managed bank account (R06-01). Lines
 * without a managed account fall back to the cached GL column (legacy rows).
 */
export async function resolveBankGl(txn: BankTransaction): Promise<ResolvedBank> {
  const baseCurrency = await companyBaseCurrency(txn.companyId);
  let bankAccount: BankAccount | null = null;
  let glAccountId: string | null = null;
  if (txn.bankStatementAccountId) {
    const [row] = await db
      .select()
      .from(bankAccounts)
      .where(
        and(
          eq(bankAccounts.id, txn.bankStatementAccountId),
          eq(bankAccounts.companyId, txn.companyId)
        )
      );
    bankAccount = (row as BankAccount | undefined) ?? null;
    glAccountId = bankAccount?.glAccountId ?? null;
  }
  if (!glAccountId) glAccountId = txn.bankAccountId ?? null;
  if (!glAccountId) {
    throw new DomainError(
      "BANK_ACCOUNT_NOT_LINKED",
      409,
      { bankAccountId: txn.bankStatementAccountId },
      "The bank account of this line has no GL account. Link one on the Bank accounts page."
    );
  }
  const glAccount = await storage.getAccount(glAccountId, txn.companyId);
  if (!glAccount) throw notFound("GL_ACCOUNT_NOT_FOUND", "Bank GL account not found");
  return {
    bankAccount,
    glAccountId,
    glAccount,
    currency: bankAccount?.currency || baseCurrency,
    baseCurrency,
  };
}

// ─── Loading ───────────────────────────────────────────────────────────────

async function loadTxn(companyId: string, txnId: string, tx?: LedgerTx): Promise<BankTransaction> {
  if (!UUID_RE.test(txnId))
    throw notFound("BANK_TRANSACTION_NOT_FOUND", "Bank transaction not found");
  const [row] = await (tx ?? db)
    .select()
    .from(bankTransactions)
    .where(and(eq(bankTransactions.id, txnId), eq(bankTransactions.companyId, companyId)));
  if (!row || row.deletedAt)
    throw notFound("BANK_TRANSACTION_NOT_FOUND", "Bank transaction not found");
  return row as BankTransaction;
}

// An unmatched historical link can still refer to a live posting. Keep the
// recorded association and require review before this line can post again.
async function assertNoRetainedPayment(tx: LedgerTx, line: BankTransaction) {
  const [retained] = await tx
    .execute(
      sql`
    SELECT 1
      FROM bank_transaction_matches m
      JOIN invoice_payments p ON p.company_id = m.company_id
        AND p.invoice_id = m.target_id AND p.journal_entry_id = m.journal_entry_id
      JOIN journal_entries j ON j.id = p.journal_entry_id AND j.company_id = p.company_id
     WHERE m.company_id = ${line.companyId} AND m.bank_transaction_id = ${line.id}
       AND m.status = 'reversed' AND m.target_type = 'invoice'
       AND j.status = 'posted' AND j.reversed_by_entry_id IS NULL
     LIMIT 1
  `
    )
    .then((result) => result.rows);
  if (retained) throw new DomainError("BANK_RETAINED_PAYMENT_REVIEW_REQUIRED", 409);
}

/**
 * T-627: inside the match transaction (bank line already locked), lock the existing journal entry a
 * journal or receipt match is about to claim and re-run the "already taken" check. Lock order is
 * always bank line, then entry, so two lines racing for one entry serialise here and the loser
 * gets 409 ENTRY_ALREADY_MATCHED instead of a second active match.
 */
/**
 * T-1071: a bank-to-bank transfer entry has one line on each bank account, so it may be matched
 * once PER bank account (the second leg), never twice on the same one. `perBank` names the
 * matching line's managed bank account; when set, only active/pending matches from that account
 * (or from legacy lines with no account) count as taking the entry. Without it any match counts.
 */
interface PerBankScope {
  bankStatementAccountId: string;
  glAccountId: string;
}

function perBankScope(
  txn: Pick<BankTransaction, "bankStatementAccountId">,
  glAccountId: string
): PerBankScope | null {
  return txn.bankStatementAccountId
    ? { bankStatementAccountId: txn.bankStatementAccountId, glAccountId }
    : null;
}

async function entryAlreadyMatched(
  exec: LedgerTx | typeof db,
  companyId: string,
  entryId: string,
  perBank?: PerBankScope | null
): Promise<boolean> {
  const [taken] = await exec
    .select({ id: bankTransactionMatches.id })
    .from(bankTransactionMatches)
    .innerJoin(bankTransactions, eq(bankTransactions.id, bankTransactionMatches.bankTransactionId))
    .leftJoin(bankAccounts, eq(bankAccounts.id, bankTransactions.bankStatementAccountId))
    .where(
      and(
        eq(bankTransactionMatches.companyId, companyId),
        eq(bankTransactionMatches.journalEntryId, entryId),
        inArray(bankTransactionMatches.status, ["active", "pending"]),
        perBank
          ? // Two bank accounts may share one GL account: a match on that GL takes the line.
            or(
              sql`COALESCE(${bankAccounts.glAccountId}, ${bankTransactions.bankAccountId}) = ${perBank.glAccountId}`,
              isNull(bankTransactions.bankStatementAccountId)
            )
          : undefined
      )
    )
    .limit(1);
  return !!taken;
}

async function lockAndCheckEntryFree(
  tx: LedgerTx,
  companyId: string,
  entryIds: Array<string | null | undefined>,
  perBank?: PerBankScope | null
): Promise<void> {
  const ids = Array.from(new Set(entryIds.filter((x): x is string => !!x))).sort();
  for (const entryId of ids) {
    const [entry] = await tx
      .select({
        id: journalEntries.id,
        status: journalEntries.status,
        reversedByEntryId: journalEntries.reversedByEntryId,
        entryKind: journalEntries.entryKind,
      })
      .from(journalEntries)
      .where(and(eq(journalEntries.id, entryId), eq(journalEntries.companyId, companyId)))
      .for("update");
    if (!entry) throw notFound("JOURNAL_ENTRY_NOT_FOUND", "Journal entry not found");
    if (entry.status !== "posted")
      throw new DomainError(
        "JOURNAL_NOT_POSTED",
        422,
        undefined,
        "Only posted entries can be matched"
      );
    if (entry.reversedByEntryId || entry.entryKind === "reversal")
      throw new DomainError("JOURNAL_REVERSED", 422, undefined, "The entry has been reversed");
    if (perBank) {
      const [onBank] = await tx
        .select({ id: journalLines.id })
        .from(journalLines)
        .where(
          and(eq(journalLines.entryId, entryId), eq(journalLines.accountId, perBank.glAccountId))
        )
        .limit(1);
      if (!onBank)
        throw new DomainError(
          "JOURNAL_NOT_CASH_SIDE",
          422,
          undefined,
          "The entry has no line on this bank account"
        );
    }
    if (await entryAlreadyMatched(tx, companyId, entryId, perBank))
      throw new DomainError(
        "ENTRY_ALREADY_MATCHED",
        409,
        undefined,
        "That entry is already matched to another bank line"
      );
  }
}

async function lockTxn(tx: LedgerTx, companyId: string, txnId: string): Promise<BankTransaction> {
  const [row] = await tx
    .select()
    .from(bankTransactions)
    .where(and(eq(bankTransactions.id, txnId), eq(bankTransactions.companyId, companyId)))
    .for("update");
  if (!row || row.deletedAt)
    throw notFound("BANK_TRANSACTION_NOT_FOUND", "Bank transaction not found");
  await assertNoRetainedPayment(tx, row);
  return row as BankTransaction;
}

export async function getMatches(
  companyId: string,
  txnId: string,
  statuses: Array<"pending" | "active" | "reversed"> = ["pending", "active"]
): Promise<BankTransactionMatch[]> {
  return db
    .select()
    .from(bankTransactionMatches)
    .where(
      and(
        eq(bankTransactionMatches.companyId, companyId),
        eq(bankTransactionMatches.bankTransactionId, txnId),
        inArray(bankTransactionMatches.status, statuses)
      )
    );
}

// ─── Targets ───────────────────────────────────────────────────────────────

export type MatchTarget =
  | { kind: "invoice"; id: string; amountFils?: number; exchangeRate?: number }
  | { kind: "bill"; id: string; amountFils?: number; exchangeRate?: number }
  | { kind: "journal"; id: string }
  | { kind: "receipt"; id: string }
  | {
      kind: "transfer";
      id: string;
      counterpartTransactionId?: string;
      /** T-375: the amount in the OTHER bank account's currency (fils); cross-currency only. */
      otherAmountFils?: number;
    }
  | {
      kind: "split";
      allocations: Array<{ type: "invoice" | "bill"; id: string; amountFils: number }>;
    }
  | ({ kind: "entry" } & CreateEntryOptions)
  | ({ kind: "rule"; ruleId: string } & CreateEntryOptions);

export interface CreateEntryOptions {
  accountId: string;
  memo?: string | null;
  /** System description key + params (shared/journal-memo.ts) stored with the entry. */
  memoKey?: string | null;
  memoParams?: Record<string, string> | null;
  vatTreatment?: VatTreatment;
  vatAmountFils?: number;
  bankFeeFils?: number;
  bankFeeAccountId?: string;
  contraAmountFils?: number;
  costCenterId?: string | null;
  postingMode?: "posted" | "draft";
}

/**
 * T-375 (interim, chief call): the largest gap, as a percentage of this side's base value, allowed
 * between the two legs of a cross-currency transfer before it is refused. Bounds the rate implied
 * by a user-supplied counterpart amount so a typo cannot book a large realised FX gain or loss.
 */
const TRANSFER_MAX_RATE_DEVIATION_PCT = 5;

export interface ApplyMatchInput {
  companyId: string;
  transactionId: string;
  actorId: string;
  target: MatchTarget;
  idempotencyKey?: string;
  req?: Request;
}

export interface ApplyMatchResult {
  status: "applied" | "replayed" | "pending_review";
  transaction: BankTransaction;
  matches: BankTransactionMatch[];
  journalEntryIds: string[];
}

interface PlannedAllocation {
  targetType: string;
  targetId: string | null;
  amountFils: number;
  journalEntryId: string | null;
  paymentId: string | null;
  accountId: string | null;
  createdJournal: boolean;
  status: "pending" | "active";
  vat?: BuiltEntry["vat"];
}

/** The cash-side rule: the entry must hit this bank GL account for the same amount and side. */
async function assertCashSideEntry(
  companyId: string,
  entryId: string,
  bankGlAccountId: string,
  absFils: number,
  inflow: boolean,
  what: "journal" | "receipt",
  /**
   * T-375: the bank's own currency and the company base. On a foreign-currency bank the statement
   * amount is in the bank currency, so the entry's FOREIGN amounts on that GL account (tagged with
   * the bank currency) must net to it; the base net is the converted value and cannot be compared.
   */
  currencies?: { bankCurrency: string; baseCurrency: string },
  /** T-1071: set for a journal match so the entry's other bank-account leg may still match. */
  perBank?: PerBankScope | null
): Promise<void> {
  const [entry] = await db
    .select()
    .from(journalEntries)
    .where(and(eq(journalEntries.id, entryId), eq(journalEntries.companyId, companyId)));
  if (!entry) throw notFound("JOURNAL_ENTRY_NOT_FOUND", "Journal entry not found");
  if (entry.status !== "posted")
    throw new DomainError(
      "JOURNAL_NOT_POSTED",
      422,
      undefined,
      "Only posted entries can be matched"
    );
  if (entry.reversedByEntryId || entry.entryKind === "reversal")
    throw new DomainError("JOURNAL_REVERSED", 422, undefined, "The entry has been reversed");
  const lines: Array<{
    accountId: string;
    debit: number;
    credit: number;
    foreignCurrency: string | null;
    foreignDebit: number | null;
    foreignCredit: number | null;
  }> = await db
    .select({
      accountId: journalLines.accountId,
      debit: journalLines.debit,
      credit: journalLines.credit,
      foreignCurrency: journalLines.foreignCurrency,
      foreignDebit: journalLines.foreignDebit,
      foreignCredit: journalLines.foreignCredit,
    })
    .from(journalLines)
    .where(eq(journalLines.entryId, entryId));
  const onBank = lines.filter((l) => l.accountId === bankGlAccountId);
  const foreignBank =
    !!currencies && currencies.bankCurrency.toUpperCase() !== currencies.baseCurrency.toUpperCase();
  // Foreign bank: only lines tagged with the bank's currency count, in that currency. A non-zero
  // line without that tag cannot be valued in the bank currency (mirrors the statement
  // reconciliation check), so the entry is refused.
  const untagged =
    foreignBank &&
    onBank.some(
      (l) =>
        (dbFils(l.debit) !== 0 || dbFils(l.credit) !== 0) &&
        (l.foreignCurrency || "").toUpperCase() !== currencies.bankCurrency.toUpperCase()
    );
  const net = untagged
    ? 0 // never equals the (non-zero) expected net
    : foreignBank
      ? onBank
          .filter(
            (l) => (l.foreignCurrency || "").toUpperCase() === currencies.bankCurrency.toUpperCase()
          )
          .reduce((s, l) => s + dbFils(l.foreignDebit) - dbFils(l.foreignCredit), 0)
      : onBank.reduce((s, l) => s + dbFils(l.debit) - dbFils(l.credit), 0);
  const expected = inflow ? absFils : -absFils;
  if (net !== expected) {
    throw new DomainError(
      what === "receipt" ? "RECEIPT_NOT_PAID_FROM_BANK" : "JOURNAL_NOT_CASH_SIDE",
      422,
      { bankGlAccountId, expectedFils: expected, entryBankNetFils: net },
      what === "receipt"
        ? "The receipt was not paid from this bank account for this amount"
        : "Only an entry with a line on this bank account for the same amount can be matched " +
            "(a sales or revenue entry is not a payment — match the invoice instead)"
    );
  }
  if (await entryAlreadyMatched(db, companyId, entryId, perBank))
    throw new DomainError(
      "ENTRY_ALREADY_MATCHED",
      409,
      undefined,
      "That entry is already matched to another bank line"
    );
}

type RecordInvoicePayment = (input: {
  invoiceId: string;
  companyId: string;
  amount: number;
  date: Date;
  method?: string;
  reference?: string | null;
  notes?: string | null;
  paymentAccountId: string;
  paymentExchangeRate?: number | null;
  createdBy: string;
}) => Promise<{ payment: { id: string }; journalEntryId: string }>;

interface BillPaymentResult {
  payment?: { id?: string; journalEntryId?: string | null } | null;
  paymentId?: string;
  journalEntryId?: string | null;
  id?: string;
}
type RecordBillPayment = (input: {
  billId: string;
  companyId: string;
  amount: string;
  amountFils: number;
  date: string;
  paymentAccountId: string;
  exchangeRate?: string;
  reference?: string | null;
  notes?: string | null;
  method?: string;
  userId: string;
  actorId: string;
}) => Promise<BillPaymentResult>;
type ReverseBillPayment = (input: {
  companyId: string;
  paymentId: string;
  billId: string | null;
  actorId: string;
  reason: string;
  tx?: LedgerTx;
  allowBankMatched?: boolean;
}) => Promise<unknown>;

async function recordInvoicePaymentFor(
  companyId: string,
  txn: BankTransaction,
  bank: ResolvedBank,
  invoiceId: string,
  amountFils: number,
  actorId: string,
  exchangeRate?: number
): Promise<{ paymentId: string; journalEntryId: string }> {
  const record = resolve<RecordInvoicePayment>("invoices.recordPayment");
  try {
    const result = await record({
      invoiceId,
      companyId,
      amount: Number(fromFils(amountFils)),
      date: new Date(`${isoDate(txn.transactionDate)}T00:00:00.000Z`),
      method: "bank_reconciliation",
      reference: txn.reference,
      notes: `Reconciled from bank statement: ${txn.description}`.slice(0, 500),
      paymentAccountId: bank.glAccountId,
      paymentExchangeRate: exchangeRate ?? null,
      createdBy: actorId,
    });
    return { paymentId: result.payment.id, journalEntryId: result.journalEntryId };
  } catch (err) {
    throw asDomainError(err);
  }
}

async function recordBillPaymentFor(
  companyId: string,
  txn: BankTransaction,
  bank: ResolvedBank,
  billId: string,
  amountFils: number,
  actorId: string,
  exchangeRate?: string
): Promise<{ paymentId: string | null; journalEntryId: string | null }> {
  const record = resolve<RecordBillPayment>("bills.recordPayment");
  try {
    const r = await record({
      billId,
      companyId,
      amount: fromFils(amountFils),
      amountFils,
      date: isoDate(txn.transactionDate),
      paymentAccountId: bank.glAccountId,
      ...(exchangeRate ? { exchangeRate } : {}),
      reference: txn.reference,
      notes: `Reconciled from bank statement: ${txn.description}`.slice(0, 500),
      method: "bank_reconciliation",
      userId: actorId,
      actorId,
    });
    return {
      paymentId: r?.payment?.id ?? r?.paymentId ?? r?.id ?? null,
      journalEntryId: r?.journalEntryId ?? r?.payment?.journalEntryId ?? null,
    };
  } catch (err) {
    throw asDomainError(err);
  }
}

/**
 * Undo an invoice payment created by a bank match through W3-A's "invoices.reversePayment"
 * (kernel reversal of the payment journal, payment row removed, invoice status restored), inside
 * the caller's ledger transaction.
 */
async function reverseInvoicePayment(
  tx: LedgerTx,
  companyId: string,
  paymentId: string,
  actorId: string,
  reason: string,
  expectedAllocation?: ReverseInvoicePaymentInput["expectedAllocation"]
) {
  return resolve<ReverseInvoicePaymentService>("invoices.reversePayment")({
    companyId,
    paymentId,
    actorId,
    reason,
    tx,
    expectedAllocation,
  });
}

/** Undo a bill payment created by a bank match through W3-B's "bills.reversePayment". */
async function reverseBillPayment(
  tx: LedgerTx | undefined,
  companyId: string,
  paymentId: string,
  billId: string | null,
  actorId: string,
  reason: string,
  allowBankMatched = false
): Promise<void> {
  await resolve<ReverseBillPayment>("bills.reversePayment")({
    companyId,
    paymentId,
    billId,
    actorId,
    reason,
    tx,
    // T-437: only the unmatch seam passes true. T-627: rollback of an unfinished apply passes
    // false, because this line owns no match row yet, so any claim belongs to another line.
    allowBankMatched,
  });
}

// ─── Entry builder (R06-21: VAT split, bank fee, FX difference) ────────────

interface BuiltEntry {
  lines: PostJournalLineInput[];
  contraAccountId: string;
  /**
   * A1 (H7/M8): what the VAT return reports for this entry. Net is signed: + a supply (inflow),
   * - a purchase (outflow). Null when the entry carries no VAT treatment.
   */
  vat: { treatment: VatTreatment; netFils: number; vatFils: number } | null;
}

async function accountIdByCode(
  companyId: string,
  code: string,
  q: LedgerTx = db
): Promise<string | null> {
  const [row] = await q
    .select({ id: accountsTable.id })
    .from(accountsTable)
    .where(and(eq(accountsTable.companyId, companyId), eq(accountsTable.code, code)));
  return row?.id ?? null;
}

async function assertPostableAccount(
  companyId: string,
  accountId: string,
  label: string,
  q: LedgerTx = db
): Promise<Account> {
  const [account] = await q
    .select()
    .from(accountsTable)
    .where(and(eq(accountsTable.id, accountId), eq(accountsTable.companyId, companyId)));
  if (!account) throw notFound("ACCOUNT_NOT_FOUND", `${label} not found`);
  if (!account.isActive || account.isArchived)
    throw new DomainError("ACCOUNT_INACTIVE", 422, undefined, `${label} is inactive`);
  return account;
}

export async function buildEntryLines(
  txn: BankTransaction,
  bank: ResolvedBank,
  opts: CreateEntryOptions,
  tx?: LedgerTx
): Promise<BuiltEntry> {
  const companyId = txn.companyId;
  const contra = await assertPostableAccount(companyId, opts.accountId, "Account", tx);
  if (contra.id === bank.glAccountId)
    throw new DomainError(
      "SAME_ACCOUNT_ENTRY",
      422,
      undefined,
      "Choose an account other than the bank account"
    );
  const inflow = Number(txn.amount) > 0;
  const absForeign = dbFils(Math.abs(Number(txn.amount)));
  if (absForeign <= 0)
    throw new DomainError("ZERO_AMOUNT_LINE", 422, undefined, "The bank line has no amount");
  const desc = txn.description.slice(0, 500);

  // Bank side (base currency; foreign amounts kept for a foreign-currency account).
  let bankBase = absForeign;
  // Rate used to convert the bank leg; also converts the fee (bank-currency fils) below.
  let bankRateText: string | null = null;
  const bankLine: PostJournalLineInput = {
    accountId: bank.glAccountId,
    description: desc,
  };
  if (bank.currency !== bank.baseCurrency) {
    if (!has("fx.getRate")) throw new DomainError("FX_UNAVAILABLE", 503);
    const getRate =
      resolve<
        (
          c: string,
          f: string,
          t: string,
          d: string,
          o?: { tx?: LedgerTx }
        ) => Promise<{ rate: number; rateText: string }>
      >("fx.getRate");
    const r = await getRate(
      companyId,
      bank.currency,
      bank.baseCurrency,
      isoDate(txn.transactionDate),
      tx ? { tx } : undefined
    );
    bankBase = mulRate(absForeign, r.rateText);
    bankRateText = r.rateText;
    bankLine.foreignCurrency = bank.currency;
    bankLine.exchangeRate = r.rateText;
    if (inflow) bankLine.foreignDebit = fromFils(absForeign);
    else bankLine.foreignCredit = fromFils(absForeign);
  }
  if (inflow) bankLine.debitFils = bankBase;
  else bankLine.creditFils = bankBase;

  const lines: PostJournalLineInput[] = [bankLine];
  // T-373: on a foreign-currency bank line the fee is entered in the bank (line) currency, so it
  // is converted with the same rate as the bank leg; `fee` below is always base-currency fils.
  const feeInLineCurrency = opts.bankFeeFils ?? 0;
  if (bankRateText !== null && !inflow && feeInLineCurrency >= absForeign)
    throw new DomainError(
      "BANK_FEE_TOO_LARGE",
      422,
      undefined,
      "The bank fee must be less than the amount"
    );
  const fee = bankRateText !== null ? mulRate(feeInLineCurrency, bankRateText) : feeInLineCurrency;
  if (fee > 0) {
    const feeAccountId = opts.bankFeeAccountId ?? (await accountIdByCode(companyId, "5110", tx));
    if (!feeAccountId)
      throw new DomainError(
        "BANK_FEE_ACCOUNT_MISSING",
        422,
        undefined,
        "Choose a bank fee account"
      );
    await assertPostableAccount(companyId, feeAccountId, "Bank fee account", tx);
    lines.push({
      accountId: feeAccountId,
      debitFils: fee,
      ...journalLine("bankFeeOn", { text: desc }),
    });
  }
  // Outflow: the bank line contains the fee. Inflow: the fee was deducted before crediting us.
  const gross = inflow ? bankBase + fee : bankBase - fee;
  if (gross <= 0)
    throw new DomainError(
      "BANK_FEE_TOO_LARGE",
      422,
      undefined,
      "The bank fee must be less than the amount"
    );

  const contraTotal = opts.contraAmountFils ?? gross;
  const fxDiff = gross - contraTotal; // > 0: bank moved more than the contra value
  if (fxDiff !== 0) {
    // Outflow paying more than the contra value is a loss; inflow receiving more is a gain.
    const isGain = inflow ? fxDiff > 0 : fxDiff < 0;
    const fxAccountId = await accountIdByCode(
      companyId,
      isGain ? ACCOUNT_CODES.FX_GAIN : ACCOUNT_CODES.FX_LOSS,
      tx
    );
    if (!fxAccountId) throw new DomainError("FX_ACCOUNT_MISSING", 422);
    const amt = Math.abs(fxDiff);
    lines.push(
      isGain
        ? { accountId: fxAccountId, creditFils: amt, ...journalLine("fxDifference") }
        : { accountId: fxAccountId, debitFils: amt, ...journalLine("fxDifference") }
    );
  }

  const treatment = opts.vatTreatment ?? "none";
  let vat = 0;
  if (treatment === "standard") {
    vat = opts.vatAmountFils ?? Math.round((contraTotal * 5) / 105);
    if (vat >= contraTotal)
      throw new DomainError("VAT_TOO_LARGE", 422, undefined, "VAT must be less than the amount");
    const vatAccountId = await accountIdByCode(
      companyId,
      inflow ? ACCOUNT_CODES.VAT_OUTPUT : ACCOUNT_CODES.VAT_INPUT,
      tx
    );
    if (!vatAccountId) throw new DomainError("VAT_ACCOUNT_MISSING", 422);
    if (vat > 0)
      lines.push(
        inflow
          ? {
              accountId: vatAccountId,
              creditFils: vat,
              ...journalLine("bankOutputVat", { text: desc }),
              systemVat: true,
            }
          : {
              accountId: vatAccountId,
              debitFils: vat,
              ...journalLine("bankInputVat", { text: desc }),
              systemVat: true,
            }
      );
  }
  const net = contraTotal - vat;
  const vatRecord =
    treatment === "none" ? null : { treatment, netFils: inflow ? net : -net, vatFils: vat };
  lines.push(
    inflow
      ? {
          accountId: contra.id,
          creditFils: net,
          description: desc,
          costCenterId: opts.costCenterId ?? null,
        }
      : {
          accountId: contra.id,
          debitFils: net,
          description: desc,
          costCenterId: opts.costCenterId ?? null,
        }
  );
  return { lines, contraAccountId: contra.id, vat: vatRecord };
}

// ─── applyMatch ────────────────────────────────────────────────────────────

function targetSignature(t: MatchTarget): Array<{ type: string; id: string | null }> {
  switch (t.kind) {
    case "split":
      return t.allocations.map((a) => ({ type: a.type, id: a.id }));
    case "entry":
      return [{ type: "entry", id: null }];
    case "rule":
      return [{ type: "rule", id: t.ruleId }];
    default:
      return [{ type: t.kind, id: t.id }];
  }
}

function sameTarget(existing: BankTransactionMatch[], t: MatchTarget): boolean {
  if (t.kind === "entry") {
    // A repeated create-entry with the same contra account is a replay; another account is not.
    return (
      existing.length === 1 &&
      existing[0].targetType === "entry" &&
      existing[0].accountId === t.accountId
    );
  }
  const want = targetSignature(t);
  if (existing.length !== want.length) return false;
  return want.every((w) =>
    existing.some((e) => e.targetType === w.type && (w.id === null || e.targetId === w.id))
  );
}

async function findByIdempotencyKey(
  companyId: string,
  key: string
): Promise<BankTransactionMatch[]> {
  const [first] = await db
    .select()
    .from(bankTransactionMatches)
    .where(
      and(
        eq(bankTransactionMatches.companyId, companyId),
        eq(bankTransactionMatches.idempotencyKey, key)
      )
    );
  if (!first) return [];
  return db
    .select()
    .from(bankTransactionMatches)
    .where(eq(bankTransactionMatches.matchGroupId, first.matchGroupId));
}

async function assertMatchable(txn: BankTransaction): Promise<void> {
  if (txn.excludedAt)
    throw new DomainError(
      "TRANSACTION_EXCLUDED",
      409,
      undefined,
      "Restore the line before matching it"
    );
}

/**
 * T-374: a bank line is in the bank account's currency, and the statement amount is what the
 * payment/receipt is recorded for. Following the cashLegFor contract (server/services/fx/
 * bank-currency.ts): a base-currency bank takes the base amount and a bank in the document's own
 * currency takes it as-is; a THIRD currency (e.g. a EUR line against a USD invoice) cannot be
 * recorded from the statement amount alone, so it is refused before anything is posted.
 */
function assertBankCurrencyMatchesDocument(
  bank: ResolvedBank,
  docCurrency: string | null | undefined,
  documentType: string
): void {
  const base = (bank.baseCurrency || "AED").toUpperCase();
  const bankCur = (bank.currency || base).toUpperCase();
  const doc = (docCurrency || base).toUpperCase();
  if (bankCur === base || bankCur === doc) return;
  throw new DomainError(
    "BANK_MATCH_CURRENCY_MISMATCH",
    409,
    { bankCurrency: bankCur, documentCurrency: doc, documentType },
    `This ${bankCur} bank line cannot be matched to a ${doc} ${documentType}. Match it to a ` +
      `${bankCur} or ${base} document, or use a ${doc} or ${base} bank account.`
  );
}

/**
 * T-419: a base-currency bank line matched to a foreign-currency document. The line carries the
 * BASE amount, but invoices.recordPayment / bills.recordPayment take a DOCUMENT-currency amount, so
 * defaulting the amount to the line (USD invoice, AED 1,050.00 line -> "USD 1,050") books the wrong
 * money. The caller must state the document-currency amount; amount x rate must equal the line
 * (exactly, no tolerance).
 * Returns the rate that will be used for posting. Runs before anything is claimed or posted.
 */
async function assertForeignAmountMatchesLine(
  companyId: string,
  bank: ResolvedBank,
  txn: BankTransaction,
  docCurrency: string,
  documentType: string,
  amountFils: number | undefined,
  explicitRate: number | undefined,
  fallbackRate: unknown,
  absFils: number
): Promise<string> {
  if (amountFils === undefined) {
    throw new DomainError(
      "BANK_MATCH_AMOUNT_REQUIRED",
      422,
      { bankCurrency: bank.currency, documentCurrency: docCurrency, documentType },
      `This ${bank.baseCurrency} bank line is matched to a ${docCurrency} ${documentType}: record the ` +
        `payment on the ${documentType} with its exchange rate, then match this bank line to that payment.`
    );
  }
  let rateText: string | null = explicitRate !== undefined ? String(explicitRate) : null;
  if (!rateText) {
    if (!has("fx.getRate")) throw new DomainError("FX_UNAVAILABLE", 503);
    const getRate =
      resolve<
        (
          c: string,
          f: string,
          t: string,
          d: string
        ) => Promise<{ rate: number; rateText: string; stale?: boolean }>
      >("fx.getRate");
    try {
      const r = await getRate(
        companyId,
        docCurrency,
        bank.baseCurrency,
        isoDate(txn.transactionDate)
      );
      if (!r.stale) rateText = r.rateText;
    } catch {
      rateText = null;
    }
  }
  if (!rateText && fallbackRate !== null && fallbackRate !== undefined && Number(fallbackRate) > 0)
    rateText = String(fallbackRate);
  if (!rateText) throw new DomainError("FX_UNAVAILABLE", 422);
  const baseFils = postedCashFils(documentType, amountFils, rateText);
  if (baseFils !== absFils) {
    throw new DomainError(
      "BANK_MATCH_AMOUNT_MISMATCH",
      409,
      { documentFils: amountFils, rate: rateText, expectedBaseFils: baseFils, bankFils: absFils },
      `${docCurrency} amount x rate does not equal the ${bank.baseCurrency} bank line. Check the ` +
        `amount and the exchange rate.`
    );
  }
  return rateText;
}

/**
 * The base-currency cash leg exactly as the posting path will compute it, so the guard proves the
 * posted figure: invoices post the exact decimal half-up product (T-472, storage/sales.ts via
 * invoice-lifecycle buildPaymentJournalLines); bills post the same half-up mulRate (cashLegFor).
 * There is no tolerance: a 1-fils difference would leave the bank GL leg off the bank line.
 */
function postedCashFils(documentType: string, amountFils: number, rateText: string): number {
  if (documentType === "invoice") {
    return toFils(baseAmountHalfUp(Number(fromFils(amountFils)), Number(rateText)));
  }
  return mulRate(amountFils, rateText);
}

/**
 * Apply one match to a bank line. Returns status "replayed" (and changes nothing) when the line
 * is already matched to the same target or the idempotency key was used before.
 */
export async function applyMatch(input: ApplyMatchInput): Promise<ApplyMatchResult> {
  const result = await applyMatchCore(input);
  if (result.status === "applied") await growthFirstReconciliation(input, result);
  return result;
}

/**
 * C2 growth ledger: the first reconciled bank item (committed, status applied) is first-eligible-action
 * evidence. A match that settles only imported opening-balance documents or an opening journal is
 * excluded. Runs after the match committed; never throws.
 */
async function growthFirstReconciliation(
  input: Pick<ApplyMatchInput, "companyId" | "transactionId" | "actorId">,
  result: ApplyMatchResult
): Promise<void> {
  try {
    // Short-circuit: once `first_action:<companyId>` exists, later reconciliations can add nothing, so
    // skip the opening-balance target queries (one indexed lookup instead of up to 2 per match).
    if (await hasFirstActionEvent(input.companyId)) return;
    const live = result.matches.filter((m) => m.status === "active");
    if (live.length === 0) return;
    let allOpening = true;
    for (const m of live) {
      if (!(await isOpeningBalanceTarget(input.companyId, m.targetType, m.targetId))) {
        allOpening = false;
        break;
      }
    }
    if (allOpening) return;
    await recordFirstActionSafe({
      companyId: input.companyId,
      source: "bank_reconciled",
      sourceRef: input.transactionId,
      actor: input.actorId,
    });
  } catch (err) {
    log.error(
      { err: err instanceof Error ? err.message : String(err) },
      "Growth first-action check failed after reconciliation; continuing"
    );
  }
}

/** True when a match target is an imported opening-balance document or opening journal. */
async function isOpeningBalanceTarget(
  companyId: string,
  targetType: string,
  targetId: string | null
): Promise<boolean> {
  if (!targetId || !UUID_RE.test(targetId)) return false;
  if (targetType === "journal") {
    const { rows } = await pool.query(
      `SELECT 1 FROM journal_entries WHERE id = $1 AND company_id = $2 AND entry_kind = 'opening' LIMIT 1`,
      [targetId, companyId]
    );
    return rows.length > 0;
  }
  if (targetType === "invoice") {
    const { rows } = await pool.query(
      `SELECT 1 FROM journal_entries WHERE company_id = $1 AND source = 'invoice'
          AND source_id::text = $2 AND entry_kind = 'opening' LIMIT 1`,
      [companyId, targetId]
    );
    return rows.length > 0;
  }
  if (targetType === "bill") {
    const { rows } = await pool.query(
      `SELECT 1 FROM vendor_bills WHERE id = $1 AND company_id = $2 AND origin = 'import' LIMIT 1`,
      [targetId, companyId]
    );
    return rows.length > 0;
  }
  return false;
}

function exceedsBank(): DomainError {
  return new DomainError("ALLOCATION_EXCEEDS_BANK", 422, undefined, "Amount exceeds the bank line");
}

async function applyMatchCore(input: ApplyMatchInput): Promise<ApplyMatchResult> {
  const { companyId, transactionId, actorId, target } = input;
  if (input.idempotencyKey) {
    const prior = await findByIdempotencyKey(companyId, input.idempotencyKey);
    if (prior.length > 0) {
      if (prior[0].bankTransactionId !== transactionId)
        throw new DomainError("IDEMPOTENCY_KEY_REUSED", 409);
      if (prior.every((m) => m.status === "reversed"))
        throw new DomainError(
          "IDEMPOTENCY_KEY_REUSED",
          409,
          undefined,
          "That match was unmatched; send a new idempotency key to match again"
        );
      const txn = await loadTxn(companyId, transactionId);
      return {
        status: "replayed",
        transaction: txn,
        matches: prior,
        journalEntryIds: prior.map((m) => m.journalEntryId).filter((x): x is string => !!x),
      };
    }
  }

  const txn = await loadTxn(companyId, transactionId);
  await assertMatchable(txn);
  const existing = await getMatches(companyId, transactionId);
  if (txn.isReconciled || existing.some((m) => m.status === "active")) {
    if (existing.length > 0 && sameTarget(existing, target)) {
      return {
        status: "replayed",
        transaction: txn,
        matches: existing,
        journalEntryIds: existing.map((m) => m.journalEntryId).filter((x): x is string => !!x),
      };
    }
    throw new DomainError(
      "ALREADY_RECONCILED",
      409,
      { matchedJournalEntryId: txn.matchedJournalEntryId ?? null },
      "This bank transaction is already reconciled. Unmatch it first."
    );
  }
  if (existing.some((m) => m.status === "pending")) {
    throw new DomainError(
      "MATCH_PENDING_REVIEW",
      409,
      undefined,
      "A draft entry for this line is waiting for review. Post or unmatch it first."
    );
  }

  await assertPeriodNotLocked(companyId, txn.transactionDate);
  const bank = await resolveBankGl(txn);
  const inflow = Number(txn.amount) > 0;
  const absFils = dbFils(Math.abs(Number(txn.amount)));
  const groupId = randomUUID();
  const idem = input.idempotencyKey ?? `bankmatch:${transactionId}:${groupId}`;

  // ── Validate targets before writing anything (404 for other-company / random ids) ──
  if (target.kind === "invoice" || target.kind === "split" || target.kind === "bill") {
    const allocs =
      target.kind === "split"
        ? target.allocations
        : [{ type: target.kind, id: target.id, amountFils: target.amountFils ?? absFils }];
    const total = allocs.reduce((s, a) => s + a.amountFils, 0);
    if (target.kind === "split" && total !== absFils) {
      throw new DomainError(
        "ALLOCATION_MISMATCH",
        422,
        { allocatedFils: total, bankFils: absFils },
        "Allocations must add up exactly to the bank amount"
      );
    }
    const baseBank =
      (bank.currency || bank.baseCurrency).toUpperCase() === bank.baseCurrency.toUpperCase();
    const isForeignDoc = (cur: string | null | undefined) =>
      baseBank && (cur || bank.baseCurrency).toUpperCase() !== bank.baseCurrency.toUpperCase();
    const postingRates = new Map<string, string>();
    /** Foreign doc vs base bank (T-419): the amount is in document currency, so no numeric compare. */
    const checkForeign = async (
      a: { id: string; amountFils: number },
      cur: string,
      type: string,
      fallbackRate: unknown
    ) => {
      if (target.kind === "split")
        throw new DomainError(
          "BANK_MATCH_SPLIT_FOREIGN",
          422,
          { documentCurrency: cur.toUpperCase(), documentType: type },
          `A split cannot include a ${cur.toUpperCase()} ${type} on a ${bank.baseCurrency} bank line. ` +
            "Record the payment on that document with its exchange rate, then match this bank line to that payment."
        );
      const rate = await assertForeignAmountMatchesLine(
        companyId,
        bank,
        txn,
        cur.toUpperCase(),
        type,
        target.amountFils,
        target.kind === "bill" || target.kind === "invoice" ? target.exchangeRate : undefined,
        fallbackRate,
        absFils
      );
      postingRates.set(a.id, rate);
    };
    const ids = new Set<string>();
    for (const a of allocs) {
      if (ids.has(a.id)) throw new DomainError("DUPLICATE_ALLOCATION", 422);
      ids.add(a.id);
      if (a.type === "invoice") {
        if (!inflow)
          throw new DomainError(
            "DIRECTION_MISMATCH",
            422,
            undefined,
            "An invoice can only match money received"
          );
        const inv = await storage.getInvoice(a.id, companyId);
        if (!inv) throw notFound("INVOICE_NOT_FOUND", "Invoice not found");
        assertBankCurrencyMatchesDocument(bank, inv.currency, "invoice");
        if (isForeignDoc(inv.currency))
          await checkForeign(a, inv.currency as string, "invoice", inv.exchangeRate);
        else if (target.kind !== "split" && total > absFils) throw exceedsBank();
      } else {
        if (inflow)
          throw new DomainError(
            "DIRECTION_MISMATCH",
            422,
            undefined,
            "A bill can only match money paid out"
          );
        const { rows } = await pool.query(
          `SELECT id, currency FROM vendor_bills WHERE id = $1 AND company_id = $2`,
          [a.id, companyId]
        );
        if (!rows[0]) throw notFound("BILL_NOT_FOUND", "Bill not found");
        assertBankCurrencyMatchesDocument(bank, rows[0].currency, "bill");
        if (isForeignDoc(rows[0].currency)) await checkForeign(a, rows[0].currency, "bill", null);
        else if (target.kind !== "split" && total > absFils) throw exceedsBank();
      }
    }
    assertBankLineDateNotInFuture(txn);
    return applyPaymentAllocations(input, txn, bank, allocs, groupId, idem, postingRates);
  }

  let plan: PlannedAllocation[] = [];
  let ledgerWork: ((tx: LedgerTx) => Promise<PlannedAllocation[]>) | null = null;
  let counterpart: BankTransaction | null = null;

  if (target.kind === "journal") {
    await assertCashSideEntry(
      companyId,
      target.id,
      bank.glAccountId,
      absFils,
      inflow,
      "journal",
      { bankCurrency: bank.currency, baseCurrency: bank.baseCurrency },
      perBankScope(txn, bank.glAccountId)
    );
    plan = [
      {
        targetType: "journal",
        targetId: target.id,
        amountFils: absFils,
        journalEntryId: target.id,
        paymentId: null,
        accountId: null,
        createdJournal: false,
        status: "active",
      },
    ];
  } else if (target.kind === "receipt") {
    if (inflow)
      throw new DomainError(
        "DIRECTION_MISMATCH",
        422,
        undefined,
        "A receipt can only match money paid out"
      );
    const receipt = await storage.getReceipt(target.id, companyId);
    if (!receipt) throw notFound("RECEIPT_NOT_FOUND", "Receipt not found");
    if (!receipt.posted || !receipt.journalEntryId)
      throw new DomainError(
        "RECEIPT_NOT_POSTED",
        422,
        undefined,
        "Post the receipt before matching it"
      );
    assertBankCurrencyMatchesDocument(bank, receipt.currency, "receipt");
    await assertCashSideEntry(
      companyId,
      receipt.journalEntryId,
      bank.glAccountId,
      absFils,
      inflow,
      "receipt",
      { bankCurrency: bank.currency, baseCurrency: bank.baseCurrency }
    );
    plan = [
      {
        targetType: "receipt",
        targetId: target.id,
        amountFils: absFils,
        journalEntryId: receipt.journalEntryId,
        paymentId: null,
        accountId: null,
        createdJournal: false,
        status: "active",
      },
    ];
  } else if (target.kind === "transfer") {
    if (!UUID_RE.test(target.id))
      throw notFound("BANK_ACCOUNT_NOT_FOUND", "Bank account not found");
    const [other] = await db
      .select()
      .from(bankAccounts)
      .where(and(eq(bankAccounts.id, target.id), eq(bankAccounts.companyId, companyId)));
    if (!other) throw notFound("BANK_ACCOUNT_NOT_FOUND", "Counterpart bank account not found");
    if (other.id === txn.bankStatementAccountId)
      throw new DomainError(
        "TRANSFER_SAME_ACCOUNT",
        422,
        undefined,
        "Choose a different bank account"
      );
    if (!other.glAccountId) throw new DomainError("BANK_ACCOUNT_NOT_LINKED", 409);
    if (other.glAccountId === bank.glAccountId)
      throw new DomainError(
        "TRANSFER_SAME_GL",
        422,
        undefined,
        "Both bank accounts use the same GL account"
      );
    // T-375: transfers between accounts of different currencies are allowed; each foreign side
    // posts at its own rate and any base difference goes to realised FX gain/loss.
    const baseCur = bank.baseCurrency.toUpperCase();
    const thisCur = (bank.currency || baseCur).toUpperCase();
    const otherCur = (other.currency || baseCur).toUpperCase();
    if (target.counterpartTransactionId) {
      counterpart = await loadTxn(companyId, target.counterpartTransactionId);
      if (counterpart.bankStatementAccountId !== other.id)
        throw new DomainError("COUNTERPART_ACCOUNT_MISMATCH", 422);
      const cpFils = dbFils(counterpart.amount);
      const sameCur = thisCur === otherCur;
      if (sameCur ? cpFils !== -dbFils(txn.amount) : cpFils === 0 || cpFils > 0 !== !inflow)
        throw new DomainError(
          "COUNTERPART_AMOUNT_MISMATCH",
          422,
          undefined,
          "The counterpart amount must be opposite"
        );
      if (counterpart.isReconciled) throw new DomainError("COUNTERPART_ALREADY_RECONCILED", 409);
      await assertPeriodNotLocked(companyId, counterpart.transactionDate);
    }
    // T-375: across currencies the other side's amount is never made up from the book rate: it
    // comes from the counterpart statement line or an explicit otherAmount.
    if (
      thisCur !== otherCur &&
      !counterpart &&
      !(target.otherAmountFils !== undefined && target.otherAmountFils > 0)
    )
      throw new DomainError(
        "TRANSFER_COUNTERPART_REQUIRED",
        422,
        { bankCurrency: thisCur, otherCurrency: otherCur },
        "A transfer between accounts of different currencies needs the counterpart statement line or the amount in the other account's currency"
      );
    if (
      counterpart &&
      thisCur !== otherCur &&
      target.otherAmountFils !== undefined &&
      target.otherAmountFils !== Math.abs(dbFils(counterpart.amount))
    )
      throw new DomainError(
        "COUNTERPART_AMOUNT_MISMATCH",
        422,
        undefined,
        "The amount in the other currency does not equal the counterpart line"
      );
    // T-536: checked after the counterpart is validated (target first, like invoices/bills) and
    // before any write: ledgerWork runs later.
    assertBankLineDateNotInFuture(txn);
    const otherGl = other.glAccountId;
    const cp = counterpart;
    ledgerWork = async (tx) => {
      // T-375: each side is measured in its own bank currency and converted at that currency's
      // rate on the line date (fx.getRate, tenant-scoped); a base-currency side needs no rate.
      const date = isoDate(txn.transactionDate);
      // The counterpart side is converted at the counterpart line's own date (statements can post
      // the two legs on different days); without a counterpart it uses this line's date.
      const otherDate = cp ? isoDate(cp.transactionDate) : date;
      const rateFor = async (cur: string, on: string): Promise<string | null> => {
        if (cur === baseCur) return null;
        if (!has("fx.getRate")) throw new DomainError("FX_UNAVAILABLE", 503);
        const getRate =
          resolve<
            (
              c: string,
              f: string,
              t: string,
              d: string,
              o?: { tx?: LedgerTx }
            ) => Promise<{ rate: number; rateText: string }>
          >("fx.getRate");
        return (await getRate(companyId, cur, baseCur, on, { tx })).rateText;
      };
      const thisRate = await rateFor(thisCur, date);
      // One currency: both legs use the same rate (a per-date rate would book a spurious FX
      // line). Only a cross-currency counterpart is converted at its own date.
      const otherRate = thisCur === otherCur ? thisRate : await rateFor(otherCur, otherDate);
      const thisBase = thisRate ? mulRate(absFils, thisRate) : absFils;
      // The other side's amount in ITS currency: the counterpart statement line, an explicit
      // otherAmount, or (one currency) the same amount. Cross-currency never derives it.
      const otherFils = cp
        ? Math.abs(dbFils(cp.amount))
        : thisCur === otherCur
          ? absFils
          : (target.otherAmountFils as number);
      const otherBase = otherRate ? mulRate(otherFils, otherRate) : otherFils;
      if (thisCur !== otherCur) {
        const diff = Math.abs(otherBase - thisBase);
        if (diff * 100 > thisBase * TRANSFER_MAX_RATE_DEVIATION_PCT) {
          throw new DomainError(
            "COUNTERPART_AMOUNT_MISMATCH",
            422,
            {
              impliedRate: new Decimal(thisBase).div(otherFils).toFixed(6),
              bookRate: otherRate ?? "1",
              thisBaseFils: thisBase,
              otherBaseFils: otherBase,
            },
            "The counterpart amount implies an exchange rate too far from the book rate"
          );
        }
      }
      const memoDesc = txn.description.slice(0, 500);
      const sideLine = (
        accountId: string,
        debit: boolean,
        fils: number,
        baseFils: number,
        cur: string,
        rate: string | null
      ): PostJournalLineInput => ({
        accountId,
        description: memoDesc,
        ...(debit ? { debitFils: baseFils } : { creditFils: baseFils }),
        ...(rate
          ? {
              foreignCurrency: cur,
              exchangeRate: rate,
              ...(debit ? { foreignDebit: fromFils(fils) } : { foreignCredit: fromFils(fils) }),
            }
          : {}),
      });
      const lines: PostJournalLineInput[] = [
        sideLine(bank.glAccountId, inflow, absFils, thisBase, thisCur, thisRate),
        sideLine(otherGl, !inflow, otherFils, otherBase, otherCur, otherRate),
      ];
      // Money in (debits) vs money out (credits) in base: the difference is realised FX.
      const debitBase = inflow ? thisBase : otherBase;
      const creditBase = inflow ? otherBase : thisBase;
      const fxDiff = debitBase - creditBase;
      if (fxDiff !== 0) {
        const isGain = fxDiff > 0;
        const fxAccountId = await accountIdByCode(
          companyId,
          isGain ? ACCOUNT_CODES.FX_GAIN : ACCOUNT_CODES.FX_LOSS,
          tx
        );
        if (!fxAccountId) throw new DomainError("FX_ACCOUNT_MISSING", 422);
        lines.push(
          isGain
            ? { accountId: fxAccountId, creditFils: fxDiff, ...journalLine("fxDifference") }
            : { accountId: fxAccountId, debitFils: -fxDiff, ...journalLine("fxDifference") }
        );
      }
      const entry = await postJournal(
        {
          companyId,
          date,
          ...journalMemo(inflow ? "transferFrom" : "transferTo", {
            account: other.nameEn,
            description: txn.description,
          }),
          source: "bank_transfer",
          sourceId: txn.id,
          idempotencyKey: `bankmatch:${groupId}`,
          status: "posted",
          lines,
        },
        { actorId, tx, audit: true }
      );
      const out: PlannedAllocation[] = [
        {
          targetType: "transfer",
          targetId: other.id,
          amountFils: absFils,
          journalEntryId: entry.entry.id,
          paymentId: null,
          accountId: otherGl,
          createdJournal: true,
          status: "active",
        },
      ];
      if (cp) {
        const locked = await lockTxn(tx, companyId, cp.id);
        if (locked.isReconciled) throw new DomainError("COUNTERPART_ALREADY_RECONCILED", 409);
        await tx
          .update(bankTransactions)
          .set({
            isReconciled: true,
            matchStatus: "matched",
            matchedType: "transfer",
            matchedJournalEntryId: entry.entry.id,
            matchConfidence: 1,
          })
          .where(and(eq(bankTransactions.id, cp.id), eq(bankTransactions.isReconciled, false)));
        await tx.insert(bankTransactionMatches).values({
          companyId,
          bankTransactionId: cp.id,
          matchGroupId: groupId,
          targetType: "transfer",
          targetId: txn.bankStatementAccountId,
          amount: Number(fromFils(otherFils)),
          journalEntryId: entry.entry.id,
          accountId: bank.glAccountId,
          createdJournal: false,
          status: "active",
          idempotencyKey: `${idem}:counterpart`,
          createdBy: actorId,
        });
      }
      return out;
    };
  } else if (target.kind === "entry" || target.kind === "rule") {
    assertBankLineDateNotInFuture(txn);
    const built = await buildEntryLines(txn, bank, target);
    const draft = target.postingMode === "draft";
    let memo = target.memo || txn.description;
    let memoKey = target.memoKey ?? null;
    if (
      target.vatTreatment &&
      target.vatTreatment !== "none" &&
      target.vatTreatment !== "standard"
    ) {
      memo = `${memo} (VAT: ${target.vatTreatment})`;
      memoKey = null; // the English VAT suffix is not part of the key's template
    }
    ledgerWork = async (tx) => {
      const entry = await postJournal(
        {
          companyId,
          date: isoDate(txn.transactionDate),
          memo: memo.slice(0, 500),
          memoKey,
          memoParams: memoKey ? (target.memoParams ?? null) : null,
          reference: txn.reference ?? null,
          source: "bank_reconciliation",
          sourceId: txn.id,
          idempotencyKey: `bankmatch:${groupId}`,
          status: draft ? "draft" : "posted",
          lines: built.lines,
          // B1 (NH1): the VAT return reports a treated bank line (exempt / zero-rated included).
          reportsVat: built.vat !== null,
        },
        { actorId, tx, audit: true }
      );
      return [
        {
          targetType: target.kind,
          targetId: target.kind === "rule" ? target.ruleId : entry.entry.id,
          amountFils: absFils,
          journalEntryId: entry.entry.id,
          paymentId: null,
          accountId: built.contraAccountId,
          createdJournal: true,
          status: draft ? "pending" : "active",
          vat: built.vat,
        },
      ];
    };
  } else {
    throw new DomainError("INVALID_MATCH_TARGET", 400);
  }

  const result = await withLedgerTx(async (tx) => {
    const locked = await lockTxn(tx, companyId, transactionId);
    if (locked.isReconciled) throw new DomainError("ALREADY_RECONCILED", 409);
    if (locked.excludedAt) throw new DomainError("TRANSACTION_EXCLUDED", 409);
    const allocations = ledgerWork ? await ledgerWork(tx) : plan;
    const toCheck = allocations.filter(
      (a) => !a.createdJournal && (a.targetType === "journal" || a.targetType === "receipt")
    );
    // T-1071: a journal entry may be matched once per bank account (transfer second leg).
    await lockAndCheckEntryFree(
      tx,
      companyId,
      toCheck.filter((a) => a.targetType === "journal").map((a) => a.journalEntryId),
      perBankScope(locked, bank.glAccountId)
    );
    await lockAndCheckEntryFree(
      tx,
      companyId,
      toCheck.filter((a) => a.targetType !== "journal").map((a) => a.journalEntryId)
    );
    const pending = allocations.every((a) => a.status === "pending");
    const inserted: BankTransactionMatch[] = [];
    for (const [i, a] of allocations.entries()) {
      const [row] = await tx
        .insert(bankTransactionMatches)
        .values({
          companyId,
          bankTransactionId: transactionId,
          matchGroupId: groupId,
          targetType: a.targetType,
          targetId: a.targetId,
          amount: Number(fromFils(a.amountFils)),
          journalEntryId: a.journalEntryId,
          paymentId: a.paymentId,
          accountId: a.accountId,
          createdJournal: a.createdJournal,
          vatTreatment: a.vat?.treatment ?? null,
          vatNetAmount: a.vat ? Number(fromFils(a.vat.netFils)) : null,
          vatAmount: a.vat ? Number(fromFils(a.vat.vatFils)) : null,
          status: a.status,
          idempotencyKey: i === 0 ? idem : `${idem}:${i}`,
          createdBy: actorId,
        })
        .returning();
      inserted.push(row as BankTransactionMatch);
    }
    const first = allocations[0];
    const [updated] = await tx
      .update(bankTransactions)
      .set({
        isReconciled: !pending,
        matchStatus: pending ? "suggested" : "matched",
        matchedType: first.targetType,
        matchedJournalEntryId: first.journalEntryId,
        matchedReceiptId: first.targetType === "receipt" ? first.targetId : null,
        matchedInvoiceId: null,
        matchConfidence: 1,
        bankAccountId: bank.glAccountId,
      })
      .where(
        and(
          eq(bankTransactions.id, transactionId),
          eq(bankTransactions.companyId, companyId),
          eq(bankTransactions.isReconciled, false)
        )
      )
      .returning();
    if (!updated) throw new DomainError("ALREADY_RECONCILED", 409);
    return { updated: updated as BankTransaction, inserted, pending };
  });

  if (target.kind === "rule") {
    await storage.incrementRuleAppliedCount(target.ruleId).catch(() => undefined);
  }
  await audit(input, "bank.reconcile", {
    before: { matchStatus: txn.matchStatus },
    after: {
      target: targetSignature(target),
      journalEntryIds: result.inserted.map((m) => m.journalEntryId),
      pendingReview: result.pending,
    },
  });
  return {
    status: result.pending ? "pending_review" : "applied",
    transaction: result.updated,
    matches: result.inserted,
    journalEntryIds: result.inserted.map((m) => m.journalEntryId).filter((x): x is string => !!x),
  };
}

/**
 * T-440: inside the match-insert transaction, lock the bills, invoices and payment rows this match
 * is about to claim and refuse (409 PAYMENT_NOT_ACTIVE) unless every payment is still live. A bill
 * payment is live when status = 'active'; an invoice payment when its row exists and has no
 * payment_reversal row (same-day voids delete the row). Caller has already locked the bank line.
 */
async function assertPaymentsStillActive(
  tx: LedgerTx,
  companyId: string,
  done: PlannedAllocation[]
): Promise<void> {
  const ids = (type: string, pick: (a: PlannedAllocation) => string | null) =>
    [...new Set(done.filter((a) => a.targetType === type).map(pick))]
      .filter((x): x is string => !!x)
      .sort();
  const billIds = ids("bill", (a) => a.targetId);
  const invoiceIds = ids("invoice", (a) => a.targetId);
  const billPaymentIds = ids("bill", (a) => a.paymentId);
  const invoicePaymentIds = ids("invoice", (a) => a.paymentId);
  const notActive = () =>
    new DomainError(
      "PAYMENT_NOT_ACTIVE",
      409,
      undefined,
      "A payment in this match was voided or reversed before the match was saved."
    );
  // An allocation without a payment id cannot be proven live: refuse instead of skipping it.
  if (done.some((a) => (a.targetType === "bill" || a.targetType === "invoice") && !a.paymentId))
    throw notActive();

  let lockedBillIds: string[] = [];
  if (billIds.length > 0) {
    const lockedBills = await tx
      .select({ id: vendorBills.id })
      .from(vendorBills)
      .where(and(inArray(vendorBills.id, billIds), eq(vendorBills.companyId, companyId)))
      .orderBy(asc(vendorBills.id))
      .for("update");
    lockedBillIds = lockedBills.map((b) => b.id);
  }
  if (invoiceIds.length > 0) {
    await tx
      .select({ id: invoices.id })
      .from(invoices)
      .where(and(inArray(invoices.id, invoiceIds), eq(invoices.companyId, companyId)))
      .orderBy(asc(invoices.id))
      .for("update");
  }
  if (billPaymentIds.length > 0) {
    const rows = await tx
      .select({ id: billPayments.id, status: billPayments.status })
      .from(billPayments)
      // bill_payments has no company_id: anchor on the company's bills locked above.
      .where(
        and(
          inArray(billPayments.id, billPaymentIds),
          inArray(billPayments.billId, lockedBillIds.length > 0 ? lockedBillIds : [""])
        )
      )
      .orderBy(asc(billPayments.id))
      .for("update");
    if (rows.length !== billPaymentIds.length || rows.some((r) => r.status !== "active"))
      throw notActive();
  }
  if (invoicePaymentIds.length > 0) {
    const rows = await tx
      .select({ id: invoicePayments.id })
      .from(invoicePayments)
      .where(
        and(
          inArray(invoicePayments.id, invoicePaymentIds),
          eq(invoicePayments.companyId, companyId)
        )
      )
      .orderBy(asc(invoicePayments.id))
      .for("update");
    if (rows.length !== invoicePaymentIds.length) throw notActive();
    const reversed = await tx
      .select({ id: invoicePayments.id })
      .from(invoicePayments)
      .where(
        and(
          eq(invoicePayments.companyId, companyId),
          eq(invoicePayments.method, PAYMENT_REVERSAL_METHOD),
          inArray(invoicePayments.reference, invoicePaymentIds)
        )
      )
      .limit(1);
    if (reversed.length > 0) throw notActive();
  }
}

/** T-729: one payment a rolled-back bank match could not reverse. */
interface CompensationFailure {
  paymentId: string | null;
  targetType: string;
  targetId: string | null;
  journalEntryId: string | null;
  code: string;
}

/** Invoice / bill allocations: each payment posts through its own module, then the line is locked in. */
async function applyPaymentAllocations(
  input: ApplyMatchInput,
  txn: BankTransaction,
  bank: ResolvedBank,
  allocs: Array<{ type: string; id: string; amountFils: number }>,
  groupId: string,
  idem: string,
  postingRates: Map<string, string> = new Map()
): Promise<ApplyMatchResult> {
  const { companyId, actorId } = input;
  const done: PlannedAllocation[] = [];
  const explicitRate = input.target.kind === "invoice" ? input.target.exchangeRate : undefined;
  const compensate = async (): Promise<CompensationFailure[]> => {
    const failures: CompensationFailure[] = [];
    for (const a of done.reverse()) {
      try {
        if (a.targetType === "invoice" && a.paymentId) {
          await withLedgerTx((tx) =>
            reverseInvoicePayment(
              tx,
              companyId,
              a.paymentId as string,
              actorId,
              "Bank match rolled back"
            )
          );
        } else if (a.targetType === "bill" && a.paymentId) {
          await withLedgerTx((tx) =>
            reverseBillPayment(
              tx,
              companyId,
              a.paymentId as string,
              a.targetId,
              actorId,
              "Bank match rolled back"
            )
          );
        }
      } catch (err) {
        // PAYMENT_ALREADY_VOIDED is the expected outcome when the guard fired because the payment
        // was already voided: nothing is left to reverse.
        const code = (err as { code?: string }).code;
        if (code === "PAYMENT_ALREADY_VOIDED") {
          log.info({ allocation: a }, "Compensation skipped: payment already voided");
          continue;
        }
        // T-627: another bank line claimed the payment entry while this apply was in flight; the
        // payment now belongs to that match and is released only by unmatching it.
        if (code === "PAYMENT_BANK_MATCHED" || code === "PAYMENT_REVERSAL_REVIEW_REQUIRED") {
          log.info(
            { allocation: a, code },
            "Compensation skipped: payment claimed by another match"
          );
          continue;
        }
        // T-729: an unexpected failure leaves the posted payment orphaned; report it to the caller
        // so a person is told (audit row + line flagged), not only the log.
        failures.push({
          paymentId: a.paymentId,
          targetType: a.targetType,
          targetId: a.targetId,
          journalEntryId: a.journalEntryId,
          code: code ?? "UNKNOWN",
        });
        log.error(
          {
            err: (err as Error).message,
            companyId,
            lineId: txn.id,
            paymentId: a.paymentId,
            targetType: a.targetType,
            targetId: a.targetId,
            journalEntryId: a.journalEntryId,
            code: code ?? "UNKNOWN",
            allocation: a,
          },
          "Compensation after failed match failed"
        );
      }
    }
    return failures;
  };

  // Lock the line first so two concurrent applies cannot both pay the invoice.
  const tryClaim = () =>
    withLedgerTx(async (tx) => {
      await lockTxn(tx, companyId, txn.id);
      return tx
        .update(bankTransactions)
        .set({
          matchStatus: "suggested",
          matchedType: "processing",
          processingSince: sql`now()`,
        })
        .where(
          and(
            eq(bankTransactions.id, txn.id),
            eq(bankTransactions.companyId, companyId),
            eq(bankTransactions.isReconciled, false),
            sql`(${bankTransactions.matchedType} IS DISTINCT FROM 'processing')`,
            sql`(${bankTransactions.matchedType} IS DISTINCT FROM ${RECOVERY_REVIEW_TYPE})`
          )
        )
        .returning({
          id: bankTransactions.id,
          // The lease token, full precision, for fencing (compared as a timestamp, not a Date).
          token: sql<string>`${bankTransactions.processingSince}::text`,
        });
    });
  let claim = await tryClaim();
  if (claim.length === 0) {
    // T-628: the line may be held by a run that crashed after claiming it.
    const outcome = await recoverStaleProcessingLine(companyId, txn);
    if (outcome === "reset") claim = await tryClaim();
    if (claim.length === 0) {
      if (outcome === "flagged" || outcome === "review") {
        throw new DomainError("BANK_LINE_RECOVERY_REVIEW", 409);
      }
      throw new DomainError("ALREADY_RECONCILED", 409);
    }
  }

  const claimToken = claim[0].token;
  // Still our claim (not reclaimed as stale by another run meanwhile)?
  const claimHeld = sql`${bankTransactions.matchedType} = 'processing' AND ${bankTransactions.processingSince} = ${claimToken}::timestamp`;

  try {
    for (const a of allocs) {
      if (a.type === "invoice") {
        const r = await recordInvoicePaymentFor(
          companyId,
          txn,
          bank,
          a.id,
          a.amountFils,
          actorId,
          postingRates.has(a.id) ? Number(postingRates.get(a.id)) : explicitRate
        );
        done.push({
          targetType: "invoice",
          targetId: a.id,
          amountFils: a.amountFils,
          journalEntryId: r.journalEntryId,
          paymentId: r.paymentId,
          accountId: null,
          createdJournal: false,
          status: "active",
        });
      } else {
        const r = await recordBillPaymentFor(
          companyId,
          txn,
          bank,
          a.id,
          a.amountFils,
          actorId,
          postingRates.get(a.id)
        );
        done.push({
          targetType: "bill",
          targetId: a.id,
          amountFils: a.amountFils,
          journalEntryId: r.journalEntryId,
          paymentId: r.paymentId,
          accountId: null,
          createdJournal: false,
          status: "active",
        });
      }
    }
    const result = await withLedgerTx(async (tx) => {
      // T-440: lock order bank line -> bills -> invoices -> payment rows (void and unmatch take
      // bill/invoice -> payment row). A void that committed between the payment transaction and
      // here is refused; one that starts later sees our committed active match (T-437/T-441).
      await lockTxn(tx, companyId, txn.id);
      // T-628 fence: a stale run whose claim was reclaimed must not complete. Throwing makes the
      // catch below compensate (reverse) the payments this run posted.
      const held = await tx
        .select({ id: bankTransactions.id })
        .from(bankTransactions)
        .where(
          and(eq(bankTransactions.id, txn.id), eq(bankTransactions.companyId, companyId), claimHeld)
        );
      if (held.length === 0) throw new DomainError("ALREADY_RECONCILED", 409);
      await assertPaymentsStillActive(tx, companyId, done);
      // T-627: the payment entries could have been journal-matched by another line meanwhile.
      await lockAndCheckEntryFree(
        tx,
        companyId,
        done.map((a) => a.journalEntryId)
      );
      const inserted: BankTransactionMatch[] = [];
      for (const [i, a] of done.entries()) {
        const [row] = await tx
          .insert(bankTransactionMatches)
          .values({
            companyId,
            bankTransactionId: txn.id,
            matchGroupId: groupId,
            targetType: a.targetType,
            targetId: a.targetId,
            amount: Number(fromFils(a.amountFils)),
            journalEntryId: a.journalEntryId,
            paymentId: a.paymentId,
            accountId: null,
            createdJournal: false,
            status: "active",
            idempotencyKey: i === 0 ? idem : `${idem}:${i}`,
            createdBy: actorId,
          })
          .returning();
        inserted.push(row as BankTransactionMatch);
      }
      const first = done[0];
      const [updated] = await tx
        .update(bankTransactions)
        .set({
          isReconciled: true,
          matchStatus: "matched",
          matchedType: done.length > 1 ? "split" : first.targetType,
          matchedInvoiceId: first.targetType === "invoice" ? first.targetId : null,
          matchedJournalEntryId: first.journalEntryId,
          matchedReceiptId: null,
          matchConfidence: 1,
          bankAccountId: bank.glAccountId,
          processingSince: null,
        })
        .where(and(eq(bankTransactions.id, txn.id), eq(bankTransactions.companyId, companyId)))
        .returning();
      return { updated: updated as BankTransaction, inserted };
    });
    await audit(input, "bank.reconcile", {
      before: { matchStatus: txn.matchStatus },
      after: { target: allocs.map((a) => ({ type: a.type, id: a.id, amountFils: a.amountFils })) },
    });
    return {
      status: "applied",
      transaction: result.updated,
      matches: result.inserted,
      journalEntryIds: result.inserted.map((m) => m.journalEntryId).filter((x): x is string => !!x),
    };
  } catch (err) {
    const failures = await compensate();
    if (failures.length > 0) {
      // T-729: never let the audit write mask the original error.
      try {
        await audit(input, "bank.match_compensation_failed", {
          after: { lineId: txn.id, failures },
        });
      } catch (auditErr) {
        log.error(
          { err: (auditErr as Error).message, companyId, lineId: txn.id },
          "Could not record bank match compensation failure"
        );
      }
    }
    await db
      .update(bankTransactions)
      .set({
        // T-729: a flagged line keeps matchStatus 'suggested' (as in T-628 recovery review) so the
        // existing unmatch path accepts it (NOT_MATCHED only fires for non-suggested lines).
        matchStatus:
          failures.length > 0
            ? "suggested"
            : txn.matchStatus === "matched"
              ? "unmatched"
              : txn.matchStatus,
        // T-729: orphaned payments remain, so hand the line to a person (same state as T-628
        // recovery review) instead of silently making it matchable again.
        matchedType: failures.length > 0 ? RECOVERY_REVIEW_TYPE : null,
        processingSince: null,
      })
      .where(
        and(
          eq(bankTransactions.id, txn.id),
          eq(bankTransactions.companyId, companyId),
          eq(bankTransactions.isReconciled, false),
          claimHeld
        )
      );
    throw err;
  }
}

/** T-628: a 'processing' claim older than this is treated as abandoned by a crashed run. */
export const STALE_PROCESSING_CLAIM_MINUTES = 10;
/** matched_type of a stale line that had payments posted: a person must unmatch it. */
const RECOVERY_REVIEW_TYPE = "processing_review";

type StaleRecovery = "none" | "reset" | "flagged" | "review";

/**
 * T-628: recover a line left 'processing' by a run that died after claiming it. The reclaim is one
 * conditional UPDATE (status processing AND lease older than the cutoff, NULL = pre-0174 claim), so
 * two recoverers cannot both win. The winner then looks for payments the crashed run posted
 * (method bank_reconciliation, the exact notes this service writes, the line's date, created since
 * the claim, not owned by an active match). None: the line goes back to unmatched. Any: the line is
 * flagged for review (it cannot refuse a retry silently); we never guess which payments belong to
 * the line, and never post a second payment.
 */
async function recoverStaleProcessingLine(
  companyId: string,
  txn: BankTransaction
): Promise<StaleRecovery> {
  return withLedgerTx(async (tx): Promise<StaleRecovery> => {
    const current = await lockTxn(tx, companyId, txn.id);
    if (current.matchedType === RECOVERY_REVIEW_TYPE) return "review";
    if (current.matchedType !== "processing" || current.isReconciled) return "none";
    const since = current.processingSince;
    if (!since) {
      // Claimed before 0174 (or by an old instance still running): no lease to judge it by. Stamp
      // it now (T-067 pattern); it becomes reclaimable one timeout later.
      await tx
        .update(bankTransactions)
        .set({ processingSince: sql`now()` })
        .where(
          and(
            eq(bankTransactions.id, txn.id),
            eq(bankTransactions.companyId, companyId),
            eq(bankTransactions.matchedType, "processing"),
            isNull(bankTransactions.processingSince)
          )
        );
      return "none";
    }
    const won = await tx
      .update(bankTransactions)
      .set({ matchedType: RECOVERY_REVIEW_TYPE, processingSince: null })
      .where(
        and(
          eq(bankTransactions.id, txn.id),
          eq(bankTransactions.companyId, companyId),
          eq(bankTransactions.isReconciled, false),
          eq(bankTransactions.matchedType, "processing"),
          sql`${bankTransactions.processingSince} < now() - make_interval(mins => ${STALE_PROCESSING_CLAIM_MINUTES})`
        )
      )
      .returning({ id: bankTransactions.id });
    if (won.length === 0) return "none";

    const notes = `Reconciled from bank statement: ${current.description}`.slice(0, 500);
    const day = isoDate(current.transactionDate);
    const sinceInv = sql`AND ip.created_at >= ${since}`;
    const sinceBill = sql`AND bp.created_at >= ${since}`;
    const posted = await tx.execute(sql`
      SELECT ip.id::text AS id FROM invoice_payments ip
      WHERE ip.company_id = ${companyId}
        AND ip.method = 'bank_reconciliation'
        AND ip.notes = ${notes}
        AND ip.date::date = ${day}::date
        ${sinceInv}
        AND NOT EXISTS (
          SELECT 1 FROM bank_transaction_matches m
          WHERE m.company_id = ${companyId} AND m.payment_id = ip.id AND m.status = 'active')
      UNION ALL
      SELECT bp.id::text AS id FROM bill_payments bp
      JOIN vendor_bills vb ON vb.id = bp.bill_id
      WHERE vb.company_id = ${companyId}
        AND bp.payment_method = 'bank_reconciliation'
        AND bp.notes = ${notes}
        AND bp.payment_date::date = ${day}::date
        ${sinceBill}
        AND NOT EXISTS (
          SELECT 1 FROM bank_transaction_matches m
          WHERE m.company_id = ${companyId} AND m.payment_id = bp.id AND m.status = 'active')
      LIMIT 20`);
    const rows = ((posted as unknown as { rows?: Array<{ id: string }> }).rows ??
      (posted as unknown as Array<{ id: string }>)) as Array<{ id: string }>;
    if (rows.length > 0) {
      log.warn(
        { companyId, lineId: txn.id, paymentIds: rows.map((r) => r.id) },
        "Stale processing bank line has posted payments: flagged for review"
      );
      return "flagged";
    }
    await tx
      .update(bankTransactions)
      .set({ matchStatus: "unmatched", matchedType: null, processingSince: null })
      .where(
        and(
          eq(bankTransactions.id, txn.id),
          eq(bankTransactions.companyId, companyId),
          eq(bankTransactions.matchedType, RECOVERY_REVIEW_TYPE)
        )
      );
    log.warn({ companyId, transactionId: txn.id }, "Stale processing bank line reset to unmatched");
    return "reset";
  });
}

async function audit(
  input: { companyId: string; actorId: string; transactionId: string; req?: Request },
  action: string,
  payload: { before?: unknown; after?: unknown }
): Promise<void> {
  const { recordAudit } = await import("./audit.service");
  await recordAudit({
    userId: input.actorId,
    companyId: input.companyId,
    action,
    entityType: "bank_transaction",
    entityId: input.transactionId,
    before: payload.before ?? null,
    after: payload.after ?? null,
    req: input.req,
  });
}

// ─── Confirm a draft created for review ─────────────────────────────────────

export async function confirmPendingEntry(input: {
  companyId: string;
  transactionId: string;
  actorId: string;
  req?: Request;
}): Promise<ApplyMatchResult> {
  const { companyId, transactionId, actorId } = input;
  const txn = await loadTxn(companyId, transactionId);
  const pending = (await getMatches(companyId, transactionId, ["pending"]))[0];
  if (!pending || !pending.journalEntryId)
    throw new DomainError("NO_PENDING_ENTRY", 409, undefined, "There is no draft entry to post");
  // T-536: a draft made on a future-dated line before T-532 must not post.
  assertBankLineDateNotInFuture(txn);
  await assertPeriodNotLocked(companyId, txn.transactionDate);
  const result = await withLedgerTx(async (tx) => {
    const locked = await lockTxn(tx, companyId, transactionId);
    if (locked.isReconciled) throw new DomainError("ALREADY_RECONCILED", 409);
    // T-570/T-764: no approvalThresholdFils on purpose. This posts a reconciliation-generated
    // entry, and journal.routes never makes a non-manual draft pending approval, so it cannot
    // meet the maker-checker path (which would also need actorMayApprove).
    await postDraft(pending.journalEntryId as string, { actorId, tx, companyId, req: input.req });
    const [m] = await tx
      .update(bankTransactionMatches)
      .set({ status: "active" })
      .where(
        and(eq(bankTransactionMatches.id, pending.id), eq(bankTransactionMatches.status, "pending"))
      )
      .returning();
    const [updated] = await tx
      .update(bankTransactions)
      .set({ isReconciled: true, matchStatus: "matched" })
      .where(eq(bankTransactions.id, transactionId))
      .returning();
    return { m: m as BankTransactionMatch, updated: updated as BankTransaction };
  });
  await audit(input, "bank.reconcile_confirm_entry", {
    after: { journalEntryId: pending.journalEntryId },
  });
  const confirmed: ApplyMatchResult = {
    status: "applied",
    transaction: result.updated,
    matches: [result.m],
    journalEntryIds: [pending.journalEntryId],
  };
  await growthFirstReconciliation(input, confirmed);
  return confirmed;
}

// ─── Unmatch (R06-02) ──────────────────────────────────────────────────────

export interface UnmatchResult {
  transaction: BankTransaction;
  reversedEntryIds: string[];
  reversedPayments: string[];
  unmatchedTransactionIds: string[];
}

const LIVE_MATCH_STATUSES = ["pending", "active"] as const;

function invoiceReversalReviewRequired(): DomainError {
  return new DomainError(
    "PAYMENT_REVERSAL_REVIEW_REQUIRED",
    409,
    undefined,
    "Review the payment and journal links before reversing this transaction."
  );
}

type InvoiceUnmatchAction =
  | { kind: "unlink" }
  | { kind: "bank-journal"; journalEntryId: string }
  | { kind: "payment"; paymentId: string; invoiceId: string; journalEntryId: string };

async function invoiceUnmatchAction(
  tx: LedgerTx,
  companyId: string,
  match: BankTransactionMatch,
  bankLine: BankTransaction
): Promise<InvoiceUnmatchAction> {
  const { paymentId, targetId, journalEntryId } = match;
  if (!targetId || match.status !== "active") throw invoiceReversalReviewRequired();
  if (!journalEntryId) {
    // The old manual route linked a fully settled invoice without creating accounting rows.
    if (
      paymentId ||
      match.createdJournal ||
      match.idempotencyKey ||
      !bankLine.isReconciled ||
      bankLine.matchStatus !== "matched" ||
      bankLine.matchedInvoiceId !== targetId ||
      bankLine.matchedJournalEntryId ||
      bankLine.matchedReceiptId ||
      (bankLine.matchedType && bankLine.matchedType !== "invoice")
    ) {
      throw invoiceReversalReviewRequired();
    }
    const [settled] = await tx
      .select({ id: invoices.id })
      .from(invoices)
      .where(
        and(
          eq(invoices.id, targetId),
          eq(invoices.companyId, companyId),
          eq(invoices.status, "paid"),
          ne(invoices.invoiceType, "credit_note"),
          sql`${sql.raw(receivableOpenSql("invoices"))} = 0`
        )
      );
    if (!settled) throw invoiceReversalReviewRequired();
    return { kind: "unlink" };
  }
  const [entry] = await tx
    .select({ source: journalEntries.source, sourceId: journalEntries.sourceId })
    .from(journalEntries)
    .innerJoin(invoices, and(eq(invoices.id, targetId), eq(invoices.companyId, companyId)))
    .where(
      and(
        eq(journalEntries.id, journalEntryId),
        eq(journalEntries.companyId, companyId),
        eq(journalEntries.status, "posted"),
        isNull(journalEntries.reversedByEntryId)
      )
    );
  if (!entry) throw invoiceReversalReviewRequired();
  if (entry.source === "bank_reconciliation" && entry.sourceId === match.bankTransactionId) {
    if (
      paymentId ||
      match.idempotencyKey ||
      !bankLine.isReconciled ||
      bankLine.matchedReceiptId ||
      (bankLine.matchedInvoiceId && bankLine.matchedInvoiceId !== targetId) ||
      (bankLine.matchedJournalEntryId && bankLine.matchedJournalEntryId !== journalEntryId)
    )
      throw invoiceReversalReviewRequired();
    return { kind: "bank-journal", journalEntryId };
  }
  if (match.createdJournal || entry.source !== "payment" || entry.sourceId !== targetId) {
    throw invoiceReversalReviewRequired();
  }

  // A historical bank match could link a journal already posted by a payment.
  // The payment ID proves which settlement was linked. It says nothing about who created it.
  const payments = await tx
    .select({
      id: invoicePayments.id,
      invoiceId: invoicePayments.invoiceId,
      companyId: invoicePayments.companyId,
    })
    .from(invoicePayments)
    .where(eq(invoicePayments.journalEntryId, journalEntryId))
    .limit(2);
  const [payment] = payments;
  if (
    payments.length !== 1 ||
    payment.companyId !== companyId ||
    payment.invoiceId !== targetId ||
    (paymentId !== null && payment.id !== paymentId)
  ) {
    throw invoiceReversalReviewRequired();
  }
  // The payment service rechecks creation provenance and sole active ownership after locking.
  return { kind: "payment", paymentId: payment.id, invoiceId: targetId, journalEntryId };
}

async function reverseInvoiceBankJournal(
  tx: LedgerTx,
  input: { companyId: string; actorId: string; req?: Request },
  match: BankTransactionMatch,
  journalEntryId: string,
  reason: string
) {
  const [entry] = await tx
    .select({ id: journalEntries.id })
    .from(journalEntries)
    .where(
      and(
        eq(journalEntries.id, journalEntryId),
        eq(journalEntries.companyId, input.companyId),
        eq(journalEntries.source, "bank_reconciliation"),
        eq(journalEntries.sourceId, match.bankTransactionId),
        eq(journalEntries.status, "posted"),
        isNull(journalEntries.reversedByEntryId)
      )
    )
    .for("update");
  if (!entry) throw invoiceReversalReviewRequired();
  // Reread references after obtaining the exact journal lock. A physical payment anywhere
  // or a second live allocation would make reversing the whole entry unsafe.
  const [payment] = await tx
    .select({ id: invoicePayments.id })
    .from(invoicePayments)
    .where(eq(invoicePayments.journalEntryId, entry.id))
    .limit(1);
  const [rival] = await tx
    .select({ id: bankTransactionMatches.id })
    .from(bankTransactionMatches)
    .where(
      and(
        eq(bankTransactionMatches.journalEntryId, entry.id),
        ne(bankTransactionMatches.id, match.id),
        inArray(bankTransactionMatches.status, LIVE_MATCH_STATUSES)
      )
    )
    .limit(1);
  if (payment || rival) throw invoiceReversalReviewRequired();
  await reverseEntry(
    entry.id,
    { reason },
    {
      actorId: input.actorId,
      tx,
      companyId: input.companyId,
      req: input.req,
    }
  );
}
function matchReviewRequired(): DomainError {
  return new DomainError(
    "BANK_MATCH_REVIEW_REQUIRED",
    409,
    undefined,
    "Review the bank match links before unmatching this transaction."
  );
}

function readUnmatchGroup(tx: LedgerTx | typeof db, transactionId: string) {
  const liveGroups = tx
    .select({ id: bankTransactionMatches.matchGroupId })
    .from(bankTransactionMatches)
    .where(
      and(
        eq(bankTransactionMatches.bankTransactionId, transactionId),
        inArray(bankTransactionMatches.status, LIVE_MATCH_STATUSES)
      )
    );
  return tx
    .select()
    .from(bankTransactionMatches)
    .where(
      and(
        inArray(bankTransactionMatches.matchGroupId, liveGroups),
        inArray(bankTransactionMatches.status, LIVE_MATCH_STATUSES)
      )
    )
    .orderBy(bankTransactionMatches.id);
}

async function lockUnmatchGroup(
  tx: LedgerTx,
  companyId: string,
  transactionId: string,
  observed: BankTransactionMatch[],
  dates: Map<string, string>,
  txnIds: string[]
) {
  const locked = await tx
    .select()
    .from(bankTransactions)
    .where(and(eq(bankTransactions.companyId, companyId), inArray(bankTransactions.id, txnIds)))
    .orderBy(bankTransactions.id)
    .for("update");
  const txn = locked.find((line) => line.id === transactionId);
  if (!txn || txn.deletedAt) {
    throw notFound("BANK_TRANSACTION_NOT_FOUND", "Bank transaction not found");
  }

  const group = await readUnmatchGroup(tx, transactionId);
  const physical = await tx
    .select({ id: bankTransactionMatches.id })
    .from(bankTransactionMatches)
    .where(
      and(
        inArray(bankTransactionMatches.bankTransactionId, txnIds),
        inArray(bankTransactionMatches.status, LIVE_MATCH_STATUSES)
      )
    );
  const observedById = new Map(observed.map((m) => [m.id, m]));
  const groupIds = new Set(group.map((m) => m.id));
  const lockedIds = new Set(locked.filter((line) => !line.deletedAt).map((line) => line.id));
  if (
    lockedIds.size !== txnIds.length ||
    group.length !== observed.length ||
    group.some((m) => {
      const previous = observedById.get(m.id);
      return (
        m.companyId !== companyId ||
        !lockedIds.has(m.bankTransactionId) ||
        previous?.companyId !== m.companyId ||
        previous.bankTransactionId !== m.bankTransactionId ||
        previous.matchGroupId !== m.matchGroupId ||
        previous.status !== m.status
      );
    }) ||
    physical.some((m) => !groupIds.has(m.id)) ||
    locked.some(
      (line) =>
        line.matchedType === "processing" || dates.get(line.id) !== isoDate(line.transactionDate)
    )
  ) {
    throw matchReviewRequired();
  }
  if (!txn.isReconciled && group.length === 0 && txn.matchStatus !== "suggested") {
    throw new DomainError("NOT_MATCHED", 409, undefined, "This bank line is not matched");
  }
  return { txn, group, bankLines: new Map(locked.map((line) => [line.id, line])) };
}

/**
 * T-410: take every bill and invoice row of the group FOR UPDATE, ordered by id, before any
 * ledger call. Payment/void paths lock the document first and the journal second (the journal
 * lock is taken inside postJournal / reverseEntry); unmatch must use that same order or it can
 * deadlock against a concurrent payment or void on the same document.
 */
async function lockUnmatchDocuments(
  tx: LedgerTx,
  companyId: string,
  group: BankTransactionMatch[]
): Promise<void> {
  // Legacy bill matches can have a payment but no target id: the payment names the bill.
  const legacyPaymentIds = group
    .filter((m) => m.targetType === "bill" && !m.targetId && m.paymentId)
    .map((m) => m.paymentId!);
  const legacyBillIds: string[] = [];
  if (legacyPaymentIds.length > 0) {
    const found = await tx.execute(
      sql`SELECT DISTINCT p.bill_id AS id
            FROM bill_payments p JOIN vendor_bills b ON b.id = p.bill_id
           WHERE b.company_id = ${companyId}
             AND p.id IN (${sql.join(
               legacyPaymentIds.map((id) => sql`${id}`),
               sql`, `
             )})`
    );
    for (const row of found.rows as Array<{ id: string }>) legacyBillIds.push(row.id);
  }
  const idsOf = (type: string) =>
    [
      ...new Set([
        ...group.filter((m) => m.targetType === type && m.targetId).map((m) => m.targetId!),
        ...(type === "bill" ? legacyBillIds : []),
      ]),
    ]
      .sort()
      .map((id) => sql`${id}`);
  const lock = async (table: "vendor_bills" | "invoices", ids: ReturnType<typeof sql>[]) => {
    if (ids.length === 0) return;
    await tx.execute(
      sql`SELECT id FROM ${sql.raw(table)}
           WHERE company_id = ${companyId} AND id IN (${sql.join(ids, sql`, `)})
           ORDER BY id FOR UPDATE`
    );
  };
  await lock("vendor_bills", idsOf("bill"));
  await lock("invoices", idsOf("invoice"));
}

export async function unmatchTransaction(input: {
  companyId: string;
  transactionId: string;
  actorId: string;
  reason?: string;
  req?: Request;
}): Promise<UnmatchResult> {
  const { companyId, transactionId, actorId } = input;
  const reason = input.reason || "Bank line unmatched";
  const first = await loadTxn(companyId, transactionId);
  const observed = await readUnmatchGroup(db, transactionId);
  const txnIds = [...new Set([transactionId, ...observed.map((m) => m.bankTransactionId)])];
  const owned = await db
    .select({ id: bankTransactions.id, date: bankTransactions.transactionDate })
    .from(bankTransactions)
    .where(and(eq(bankTransactions.companyId, companyId), inArray(bankTransactions.id, txnIds)));
  const dates = new Map(owned.map(({ id, date }) => [id, isoDate(date)]));
  if (!first.isReconciled && observed.length === 0 && first.matchStatus !== "suggested") {
    throw new DomainError("NOT_MATCHED", 409, undefined, "This bank line is not matched");
  }
  // The period guard borrows a connection. Run it before the bank lock transaction
  // and verify that each bank date still agrees once the rows are locked.
  for (const date of dates.values()) await assertPeriodNotLocked(companyId, date);

  const reversedEntryIds: string[] = [];
  const reversedPayments: string[] = [];
  const retainedPaymentIds: string[] = [];
  const result = await withLedgerTx(async (tx) => {
    const { txn, group, bankLines } = await lockUnmatchGroup(
      tx,
      companyId,
      transactionId,
      observed,
      dates,
      txnIds
    );
    await lockUnmatchDocuments(tx, companyId, group);
    const invoiceActions = new Map<string, InvoiceUnmatchAction>();
    for (const m of group) {
      if (m.targetType === "invoice") {
        const line = bankLines.get(m.bankTransactionId);
        if (!line) throw matchReviewRequired();
        const action = await invoiceUnmatchAction(tx, companyId, m, line);
        invoiceActions.set(m.id, action);
        if (action.kind === "payment") {
          const { paymentId, invoiceId, journalEntryId } = action;
          // Keep the locked historical bank summary available for payment provenance.
          const payment = await reverseInvoicePayment(tx, companyId, paymentId, actorId, reason, {
            matchId: m.id,
            bankTransactionId: m.bankTransactionId,
            invoiceId,
            journalEntryId,
            legacyUnmatch: true,
          });
          if (payment.reversed) {
            reversedPayments.push(paymentId);
            reversedEntryIds.push(journalEntryId);
          } else {
            retainedPaymentIds.push(paymentId);
          }
        }
      }
    }
    // T-1071: an entry this unmatch would reverse may be the second leg of a transfer matched by
    // another bank line. Reversing it would leave that line matched to a reversed entry, so the
    // other line must be unmatched first. The entry row lock serialises against a concurrent
    // second-leg match (applyMatch takes bank line then entry, as here).
    const groupTxnIds = new Set(txnIds);
    const reversingEntryIds = [
      ...new Set(
        group
          .filter((m) => m.journalEntryId && (m.createdJournal || m.status === "pending"))
          .map((m) => m.journalEntryId as string)
      ),
    ].sort();
    for (const entryId of reversingEntryIds) {
      await tx
        .select({ id: journalEntries.id })
        .from(journalEntries)
        .where(and(eq(journalEntries.id, entryId), eq(journalEntries.companyId, companyId)))
        .for("update");
      const others = await tx
        .select({ bankTransactionId: bankTransactionMatches.bankTransactionId })
        .from(bankTransactionMatches)
        .where(
          and(
            eq(bankTransactionMatches.companyId, companyId),
            eq(bankTransactionMatches.journalEntryId, entryId),
            inArray(bankTransactionMatches.status, ["active", "pending"])
          )
        );
      if (others.some((o) => !groupTxnIds.has(o.bankTransactionId)))
        throw new DomainError(
          "UNMATCH_OTHER_LEG_MATCHED",
          409,
          undefined,
          "Another bank line is matched to this entry (the other leg of the transfer). Unmatch that line first."
        );
    }
    // Clear bank references before removing or reversing the matched entries below.
    const rows: BankTransaction[] = await tx
      .update(bankTransactions)
      .set({
        isReconciled: false,
        matchStatus: "unmatched",
        matchedType: null,
        matchedJournalEntryId: null,
        matchedReceiptId: null,
        matchedInvoiceId: null,
        matchConfidence: null,
      })
      .where(and(eq(bankTransactions.companyId, companyId), inArray(bankTransactions.id, txnIds)))
      .returning();
    const reversedSources = new Set<string>();
    for (const m of group) {
      const invoiceAction = invoiceActions.get(m.id);
      if (invoiceAction) {
        if (invoiceAction.kind === "bank-journal") {
          await reverseInvoiceBankJournal(tx, input, m, invoiceAction.journalEntryId, reason);
          reversedEntryIds.push(invoiceAction.journalEntryId);
        }
      } else if (m.targetType === "receipt") {
        // Receipt matches usually link a journal owned by the receipt. Reverse a bank-created
        // journal only when this exact entry proves it was posted for the matched bank line.
        if (m.createdJournal) {
          if (!m.journalEntryId || !m.targetId) throw matchReviewRequired();
          const [receipt] = await tx
            .select({ id: receipts.id })
            .from(receipts)
            .where(and(eq(receipts.id, m.targetId), eq(receipts.companyId, companyId)));
          if (!receipt) throw matchReviewRequired();
          const [entry] = await tx
            .select({
              id: journalEntries.id,
              source: journalEntries.source,
              sourceId: journalEntries.sourceId,
              status: journalEntries.status,
              reversedBy: journalEntries.reversedByEntryId,
            })
            .from(journalEntries)
            .where(
              and(eq(journalEntries.id, m.journalEntryId), eq(journalEntries.companyId, companyId))
            )
            .for("update");
          if (!entry) throw matchReviewRequired();
          const receiptOwned = entry.source === "receipt" && entry.sourceId === receipt.id;
          if (!entry.reversedBy && !receiptOwned) {
            if (
              entry.source !== "bank_reconciliation" ||
              entry.sourceId !== m.bankTransactionId ||
              entry.status !== "posted"
            )
              throw matchReviewRequired();
            await reverseEntry(entry.id, { reason }, { actorId, tx, companyId, req: input.req });
            reversedEntryIds.push(entry.id);
          }
        }
      } else if (m.status === "pending" && m.journalEntryId) {
        // A draft created for review has no ledger effect: remove it so it cannot be posted later.
        // A draft someone has since posted is reversed instead.
        const [je] = await tx
          .select({ status: journalEntries.status })
          .from(journalEntries)
          .where(
            and(eq(journalEntries.id, m.journalEntryId), eq(journalEntries.companyId, companyId))
          );
        if (je?.status === "draft") {
          await deleteDraft(m.journalEntryId, { actorId, tx, companyId, req: input.req });
        } else if (je?.status === "posted") {
          await reverseEntry(
            m.journalEntryId,
            { reason },
            { actorId, tx, companyId, req: input.req }
          );
          reversedEntryIds.push(m.journalEntryId);
        }
      } else if (m.createdJournal && m.journalEntryId) {
        const [je] = await tx
          .select({ source: journalEntries.source, sourceId: journalEntries.sourceId })
          .from(journalEntries)
          .where(
            and(eq(journalEntries.id, m.journalEntryId), eq(journalEntries.companyId, companyId))
          );
        const key = `${je?.source}:${je?.sourceId}`;
        if (je?.sourceId && !reversedSources.has(key)) {
          reversedSources.add(key);
          const rev = await reverseBySource(
            companyId,
            je.source,
            je.sourceId,
            { reason },
            { actorId, tx, companyId, req: input.req }
          );
          for (const r of rev) reversedEntryIds.push(r.original.id);
        }
      } else if (m.targetType === "bill" && m.paymentId) {
        await reverseBillPayment(tx, companyId, m.paymentId, m.targetId, actorId, reason, true);
        reversedPayments.push(m.paymentId);
        if (m.journalEntryId) reversedEntryIds.push(m.journalEntryId);
      }
      await tx
        .update(bankTransactionMatches)
        .set({ status: "reversed", reversedAt: new Date(), reversedBy: actorId })
        .where(eq(bankTransactionMatches.id, m.id));
    }
    return {
      txn,
      group,
      transaction: rows.find((r) => r.id === transactionId) as BankTransaction,
    };
  });
  await audit(input, "bank.unmatch", {
    before: { matchStatus: result.txn.matchStatus, matches: result.group.map((m) => m.id) },
    after: { reversedEntryIds, reversedPayments, retainedPaymentIds },
  });
  return {
    transaction: result.transaction,
    reversedEntryIds,
    reversedPayments,
    unmatchedTransactionIds: txnIds,
  };
}

// ─── Rules (R06-04, R06-15) ────────────────────────────────────────────────

export function ruleFieldValue(
  txn: { description: string; reference: string | null; amount: number },
  field: string
): string | null {
  switch (field) {
    case "description":
      return txn.description;
    case "reference":
      return txn.reference;
    case "amount":
      return fromFils(dbFils(Math.abs(Number(txn.amount))));
    default:
      return null;
  }
}

type RuleLike = Pick<ReconciliationRule, "matchField" | "matchType" | "matchValue" | "direction">;

const compiledByRule = new Map<string, CompiledRule>();
let compiledCacheStates = 0;
/** Bound the cache by total NFA states (each state is a few typed-array bytes), not just count. */
const MAX_CACHED_STATES = 100_000;

/** Compile a rule's regex once (cached by pattern); non-regex rules have nothing to compile. */
export function compileRuleMatcher(rule: Pick<RuleLike, "matchType" | "matchValue">): CompiledRule {
  if (rule.matchType !== "regex") return { ok: false, reason: "Not a regex rule" };
  let c = compiledByRule.get(rule.matchValue);
  if (!c) {
    c = compileRule(rule.matchValue);
    const cost = c.ok ? c.states : 1;
    if (compiledByRule.size >= 500 || compiledCacheStates + cost > MAX_CACHED_STATES) {
      compiledByRule.clear();
      compiledCacheStates = 0;
    }
    compiledByRule.set(rule.matchValue, c);
    compiledCacheStates += cost;
  }
  return c;
}

/** Why a saved regex rule cannot run (null when fine or not a regex rule). */
export function ruleInvalidReason(rule: Pick<RuleLike, "matchType" | "matchValue">): string | null {
  if (rule.matchType !== "regex") return null;
  const c = compileRuleMatcher(rule);
  return c.ok ? null : c.reason;
}

/**
 * T-416: work budget for one rule run (or one suggestion pass). Each regex test costs at most
 * (length + 1) x states NFA steps (T-399) and runs synchronously, so a run that sums `lastSteps()`
 * and stops at the budget bounds the total work. 10M steps is roughly 0.5-0.7 s of matching on
 * the worst accepted pattern with ASCII text and 1.0-1.35 s with Arabic (non-Latin) text; a
 * normal rule (about 10 states, 100-char description) costs ~1,000 steps, so 10,000 line x rule
 * regex tests still fit. Because one accepted rule can cost ~1M steps on a single 2000-char
 * line, the run also yields every RULE_RUN_YIELD_EVERY_STEPS steps, not only every N lines, so
 * the event loop is never held for more than a fraction of the budget.
 */
export const RULE_RUN_STEP_BUDGET = 10_000_000;
/** Yield to the event loop after this many lines so other tenants' requests are served. */
export const RULE_RUN_YIELD_EVERY_LINES = 50;
/** ...and after this many regex steps since the last yield (inner rule loop). */
export const RULE_RUN_YIELD_EVERY_STEPS = 250_000;

export interface RuleStepMeter {
  steps: number;
}

export const yieldToEventLoop = (): Promise<void> =>
  new Promise((resolve) => setImmediate(resolve));

export function ruleMatches(
  rule: RuleLike,
  txn: { description: string; reference: string | null; amount: number },
  compiled?: CompiledRule,
  meter?: RuleStepMeter
): boolean {
  const dir = rule.direction ?? "any";
  if (dir === "inflow" && !(Number(txn.amount) > 0)) return false;
  if (dir === "outflow" && !(Number(txn.amount) < 0)) return false;
  const value = ruleFieldValue(txn, rule.matchField);
  if (value === null || value === undefined) return false;
  const field = value.toLowerCase();
  let want: string;
  if (rule.matchField === "amount") {
    // T-563: a non-numeric amount value (legacy row) is "no match", never a crash.
    const f = tryToFils(rule.matchValue, { rounding: "halfUp" });
    if (f === null) return false;
    want = fromFils(f);
  } else {
    want = rule.matchValue.toLowerCase();
  }
  switch (rule.matchType) {
    case "contains":
      return field.includes(want);
    case "exact":
      return field === want;
    case "starts_with":
      return field.startsWith(want);
    case "regex": {
      // Never hand a user pattern to V8: matching is the linear-time NFA (T-399).
      const c = compiled ?? compileRuleMatcher(rule);
      if (!c.ok) return false;
      const hit = c.test(value.slice(0, 2000));
      if (meter) meter.steps += c.lastSteps();
      return hit;
    }
    default:
      return false;
  }
}

export interface RuleRunResult {
  matched: number;
  posted: number;
  pendingReview: number;
  totalUnreconciled: number;
  rulesEvaluated: number;
  /** `bankTransactionId` is null for rule-level errors (a rule skipped before any line is read). */
  errors: Array<{
    bankTransactionId: string | null;
    ruleId: string | null;
    code: string;
    message: string;
  }>;
}

const RULE_RUN_LOCK_NS = 1004;
const ruleRunsInFlight = new Set<string>();
let ruleRunsActive = 0;
let warnedSmallPool = false;

function rulePoolMax(): number {
  return (pool as unknown as { options?: { max?: number } }).options?.max ?? 10;
}

/**
 * T-416: the most rule runs this process runs at once, across all companies. Each run pins one
 * pooled connection for its advisory lock, so a quarter of the pool at most (never below 1)
 * leaves the rest for the runs' own queries and for every other request.
 */
export function ruleRunGlobalCap(): number {
  return Math.max(1, Math.floor(rulePoolMax() / 4));
}

/**
 * T-416: one rule run per company at a time (409 RULE_RUN_IN_PROGRESS) and a global in-process
 * cap on concurrent runs (429 RULE_RUN_BUSY, checked before a connection is taken). The
 * in-process set rejects same-instance repeats cheaply; a Postgres session advisory lock
 * (released in `finally`, and dropped with the connection if that fails) covers other
 * instances. Session advisory locks need a direct (non-transaction-pooler) database connection;
 * on Vercel (pool of 2) the guard is skipped and single-flight relies on the Redis-backed
 * limiter (see docs/release/vercel-uae-production-config.md).
 */
export async function withRuleRunLock<T>(companyId: string, fn: () => Promise<T>): Promise<T> {
  const busy = () =>
    new DomainError(
      "RULE_RUN_IN_PROGRESS",
      409,
      undefined,
      "A rule run is already in progress for this company"
    );
  if (ruleRunsInFlight.has(companyId)) throw busy();
  if (ruleRunsActive >= ruleRunGlobalCap())
    throw new DomainError(
      "RULE_RUN_BUSY",
      429,
      { retryAfterSeconds: 5 },
      "Too many rule runs are in progress. Try again shortly."
    );
  ruleRunsInFlight.add(companyId);
  ruleRunsActive++;
  // Session-level lock on ONE dedicated connection, so the lock and its unlock use the same
  // session (a transaction wrapping the run would hold that connection against the run's own
  // queries). If the unlock fails the connection is destroyed, which drops the lock.
  type LockClient = {
    query: (sql: string, params: unknown[]) => Promise<{ rows?: Array<{ locked?: boolean }> }>;
    release: (destroy?: boolean) => void;
    on: (event: "error", fn: (err: Error) => void) => unknown;
    off: (event: "error", fn: (err: Error) => void) => unknown;
  };
  let client: LockClient | null = null;
  let locked = false;
  let broken = false;
  // The held client sits idle while the run works; without a listener a dropped connection
  // would raise an unhandled 'error' event and crash the process.
  const onClientError = (err: Error) => {
    broken = true;
    log.warn(
      { companyId, code: (err as { code?: string }).code },
      "Rule run lock connection error"
    );
  };
  try {
    // A tiny pool (the PGlite test harness, Vercel's 2) cannot spare a connection for the whole
    // run without starving the run's own queries; there the in-process guard is the only one.
    if (rulePoolMax() < 4) {
      if (!warnedSmallPool) {
        warnedSmallPool = true;
        log.warn(
          { poolMax: rulePoolMax() },
          "Rule run advisory lock skipped: database pool is smaller than 4"
        );
      }
      return await fn();
    }
    client = (await pool.connect()) as unknown as LockClient;
    client.on("error", onClientError);
    const res = await client.query("SELECT pg_try_advisory_lock($1, hashtext($2)) AS locked", [
      RULE_RUN_LOCK_NS,
      companyId,
    ]);
    locked = !!res.rows?.[0]?.locked;
    if (!locked) throw busy();
    return await fn();
  } finally {
    if (client && locked && !broken) {
      try {
        await client.query("SELECT pg_advisory_unlock($1, hashtext($2))", [
          RULE_RUN_LOCK_NS,
          companyId,
        ]);
      } catch {
        broken = true;
      }
    }
    if (client) {
      client.off("error", onClientError);
      // A broken connection is destroyed, which also drops any session lock it held.
      client.release(broken ? true : undefined);
    }
    ruleRunsActive--;
    ruleRunsInFlight.delete(companyId);
  }
}

/** Apply active rules to unreconciled lines: each hit creates a real entry or a review draft. */
export async function runReconciliationRules(input: {
  companyId: string;
  actorId: string;
  req?: Request;
  /** Test seam: override RULE_RUN_STEP_BUDGET. */
  stepBudget?: number;
  /** Test seam: replace the event-loop yield (so a test can count yields). */
  yieldFn?: () => Promise<void>;
  /** Test seam: override RULE_RUN_YIELD_EVERY_STEPS. */
  yieldEverySteps?: number;
}): Promise<RuleRunResult> {
  const { companyId, actorId } = input;
  const budget = input.stepBudget ?? RULE_RUN_STEP_BUDGET;
  const meter: RuleStepMeter = { steps: 0 };
  const yieldNow = input.yieldFn ?? yieldToEventLoop;
  const yieldEverySteps = input.yieldEverySteps ?? RULE_RUN_YIELD_EVERY_STEPS;
  let stepsAtYield = 0;
  const rules: ReconciliationRule[] = (
    await db
      .select()
      .from(reconciliationRules)
      .where(
        and(eq(reconciliationRules.companyId, companyId), eq(reconciliationRules.isActive, true))
      )
  )
    .filter((r: ReconciliationRule) => !!r.accountId)
    .sort((a: ReconciliationRule, b: ReconciliationRule) => b.priority - a.priority);
  const lines: BankTransaction[] = await db
    .select()
    .from(bankTransactions)
    .where(
      and(
        eq(bankTransactions.companyId, companyId),
        eq(bankTransactions.isReconciled, false),
        isNull(bankTransactions.deletedAt),
        isNull(bankTransactions.excludedAt)
      )
    )
    // Oldest first, so a budget stop leaves the newest lines for the next run.
    .orderBy(asc(bankTransactions.transactionDate), asc(bankTransactions.id));
  const out: RuleRunResult = {
    matched: 0,
    posted: 0,
    pendingReview: 0,
    totalUnreconciled: lines.length,
    rulesEvaluated: rules.length,
    errors: [],
  };
  const usable = new Map<string, CompiledRule>();
  const runnable: ReconciliationRule[] = [];
  for (const r of rules) {
    if (r.matchType === "regex") {
      const c = compileRuleMatcher(r);
      if (!c.ok) {
        out.errors.push({
          bankTransactionId: null,
          ruleId: r.id,
          code: "RULE_REGEX_NOT_ALLOWED",
          message: `Rule "${r.name}" skipped: ${c.reason}`,
        });
        log.warn({ ruleId: r.id, companyId, reason: c.reason }, "Reconciliation rule skipped");
        continue;
      }
      usable.set(r.id, c);
    }
    runnable.push(r);
  }
  let lineNo = 0;
  for (const txn of lines) {
    if (lineNo++ % RULE_RUN_YIELD_EVERY_LINES === 0 && lineNo > 1) {
      await yieldNow();
      stepsAtYield = meter.steps;
    }
    let rule: ReconciliationRule | undefined;
    let crossedBy: string | null = null;
    if (meter.steps <= budget) {
      for (const r of runnable) {
        if (ruleMatches(r, txn, usable.get(r.id), meter)) {
          rule = r;
          break;
        }
        if (meter.steps > budget) {
          crossedBy = r.id;
          break;
        }
        if (meter.steps - stepsAtYield > yieldEverySteps) {
          await yieldNow();
          stepsAtYield = meter.steps;
        }
      }
    }
    if (!rule && meter.steps > budget) {
      out.errors.push({
        bankTransactionId: null,
        ruleId: crossedBy,
        code: "RULE_RUN_BUDGET_EXCEEDED",
        message: "Rule run stopped: the regex work budget for one run was exceeded",
      });
      log.warn(
        { companyId, steps: meter.steps, budget },
        "Reconciliation rule run budget exceeded"
      );
      break;
    }
    if (!rule) continue;
    try {
      const r = await applyMatch({
        companyId,
        transactionId: txn.id,
        actorId,
        req: input.req,
        // No fixed key: the row lock + is_reconciled check make a repeat run a no-op, and a
        // line that was unmatched must be able to match the rule again.
        target: {
          kind: "rule",
          ruleId: rule.id,
          accountId: rule.accountId as string,
          vatTreatment: (rule.vatTreatment as VatTreatment) ?? "none",
          memo: rule.memo || `${rule.name}: ${txn.description}`,
          postingMode: rule.requireReview ? "draft" : "posted",
        },
      });
      if (r.status === "replayed") continue;
      out.matched++;
      if (r.status === "pending_review") out.pendingReview++;
      else out.posted++;
      if (rule.category && !txn.category) {
        await db
          .update(bankTransactions)
          .set({ category: rule.category })
          .where(eq(bankTransactions.id, txn.id));
      }
    } catch (err) {
      const e = publicErrorMessage(err);
      out.errors.push({
        bankTransactionId: txn.id,
        ruleId: rule.id,
        code: e.code,
        message: e.message,
      });
    }
  }
  return out;
}

/** Normalised payee key: the leading alphabetic words of a description. */
export function payeeKey(description: string): string {
  return description
    .toUpperCase()
    .replace(/[^A-Z؀-ۿ ]+/g, " ")
    .split(/\s+/)
    .filter(
      (w) =>
        w.length > 2 &&
        ![
          "POS",
          "PURCHASE",
          "PAYMENT",
          "TRANSFER",
          "INWARD",
          "OUTWARD",
          "DEBIT",
          "CREDIT",
          "CARD",
          "THE",
        ].includes(w)
    )
    .slice(0, 2)
    .join(" ")
    .trim();
}

export interface RuleSuggestion {
  matchValue: string;
  accountId: string;
  accountCode: string | null;
  accountName: string | null;
  occurrences: number;
  direction: "inflow" | "outflow";
}

/** Payee memory: payees coded to the same account at least twice and not covered by a rule. */
export async function suggestRulesFromHistory(
  companyId: string,
  opts: { stepBudget?: number } = {}
): Promise<RuleSuggestion[]> {
  const budget = opts.stepBudget ?? RULE_RUN_STEP_BUDGET;
  const meter: RuleStepMeter = { steps: 0 };
  const { rows } = await pool.query(
    `SELECT bt.description, bt.amount::text AS amount, m.account_id, a.code, a.name_en
       FROM bank_transaction_matches m
       JOIN bank_transactions bt ON bt.id = m.bank_transaction_id
       LEFT JOIN accounts a ON a.id = m.account_id
      WHERE m.company_id = $1 AND m.status = 'active' AND m.target_type IN ('entry', 'rule')
        AND m.account_id IS NOT NULL`,
    [companyId]
  );
  const rules: ReconciliationRule[] = await db
    .select()
    .from(reconciliationRules)
    .where(eq(reconciliationRules.companyId, companyId));
  const groups = new Map<string, RuleSuggestion>();
  for (const r of rows as Array<{
    description: string;
    amount: string;
    account_id: string;
    code: string | null;
    name_en: string | null;
  }>) {
    const key = payeeKey(r.description);
    if (!key) continue;
    const direction = Number(r.amount) > 0 ? "inflow" : "outflow";
    const id = `${key}|${r.account_id}|${direction}`;
    const g = groups.get(id) ?? {
      matchValue: key.toLowerCase(),
      accountId: r.account_id,
      accountCode: r.code,
      accountName: r.name_en,
      occurrences: 0,
      direction,
    };
    g.occurrences++;
    groups.set(id, g);
  }
  const uncovered: RuleSuggestion[] = [];
  let n = 0;
  for (const g of groups.values()) {
    if (g.occurrences < 2) continue;
    if (n++ % RULE_RUN_YIELD_EVERY_LINES === 0 && n > 1) await yieldToEventLoop();
    if (meter.steps > budget) {
      log.warn({ companyId, steps: meter.steps, budget }, "Rule suggestion budget exceeded");
      break;
    }
    const covered = rules.some(
      (r) =>
        r.matchField === "description" &&
        ruleMatches(
          r,
          {
            description: g.matchValue,
            reference: null,
            amount: g.direction === "inflow" ? 1 : -1,
          },
          undefined,
          meter
        )
    );
    if (!covered) uncovered.push(g);
  }
  return uncovered.sort((a, b) => b.occurrences - a.occurrences).slice(0, 25);
}

// ─── Transactions: edit / exclude / delete / import history (R06-22) ────────

async function assertEditable(txn: BankTransaction): Promise<void> {
  if (txn.isReconciled || txn.matchStatus === "matched")
    throw new DomainError(
      "TRANSACTION_RECONCILED",
      409,
      undefined,
      "Unmatch the line before changing it"
    );
  const pending = await getMatches(txn.companyId, txn.id, ["pending", "active"]);
  if (pending.length > 0)
    throw new DomainError(
      "MATCH_PENDING_REVIEW",
      409,
      undefined,
      "Unmatch the line before changing it"
    );
}

export async function editTransaction(input: {
  companyId: string;
  transactionId: string;
  actorId: string;
  patch: { description?: string; category?: string | null; reference?: string | null };
  req?: Request;
}): Promise<BankTransaction> {
  const txn = await loadTxn(input.companyId, input.transactionId);
  await assertEditable(txn);
  const [row] = await db
    .update(bankTransactions)
    .set(input.patch)
    .where(
      and(
        eq(bankTransactions.id, txn.id),
        eq(bankTransactions.companyId, input.companyId),
        eq(bankTransactions.isReconciled, false)
      )
    )
    .returning();
  if (!row) throw new DomainError("TRANSACTION_RECONCILED", 409);
  await audit(input, "bank.transaction_edit", {
    before: { description: txn.description, category: txn.category, reference: txn.reference },
    after: input.patch,
  });
  return row as BankTransaction;
}

export async function setExcluded(input: {
  companyId: string;
  transactionId: string;
  actorId: string;
  exclude: boolean;
  reason?: string;
  req?: Request;
}): Promise<BankTransaction> {
  const txn = await loadTxn(input.companyId, input.transactionId);
  if (input.exclude) await assertEditable(txn);
  const [row] = await db
    .update(bankTransactions)
    .set(
      input.exclude
        ? {
            excludedAt: new Date(),
            excludedBy: input.actorId,
            excludeReason: input.reason ?? null,
            matchStatus: "unmatched",
          }
        : { excludedAt: null, excludedBy: null, excludeReason: null }
    )
    .where(
      and(
        eq(bankTransactions.id, txn.id),
        eq(bankTransactions.companyId, input.companyId),
        eq(bankTransactions.isReconciled, false)
      )
    )
    .returning();
  if (!row) throw new DomainError("TRANSACTION_RECONCILED", 409);
  await audit(input, input.exclude ? "bank.transaction_exclude" : "bank.transaction_restore", {
    after: { reason: input.reason ?? null },
  });
  return row as BankTransaction;
}

export async function softDeleteTransaction(input: {
  companyId: string;
  transactionId: string;
  actorId: string;
  reason: string;
  req?: Request;
}): Promise<BankTransaction> {
  const txn = await loadTxn(input.companyId, input.transactionId);
  await assertEditable(txn);
  const [row] = await db
    .update(bankTransactions)
    .set({
      deletedAt: new Date(),
      deletedBy: input.actorId,
      excludeReason: input.reason,
      matchStatus: "unmatched",
    })
    .where(
      and(
        eq(bankTransactions.id, txn.id),
        eq(bankTransactions.companyId, input.companyId),
        eq(bankTransactions.isReconciled, false)
      )
    )
    .returning();
  if (!row) throw new DomainError("TRANSACTION_RECONCILED", 409);
  await audit(input, "bank.transaction_delete", {
    before: { description: txn.description, amount: txn.amount, date: txn.transactionDate },
    after: { reason: input.reason },
  });
  return row as BankTransaction;
}

/** Undo an import: remove its unreconciled rows; reconciled rows stay (they have ledger effect). */
export async function undoImportBatch(input: {
  companyId: string;
  batchId: string;
  actorId: string;
  req?: Request;
}): Promise<{ removed: number; keptReconciled: number }> {
  if (!UUID_RE.test(input.batchId)) throw notFound("IMPORT_BATCH_NOT_FOUND");
  const [batch] = await db
    .select()
    .from(bankImportBatches)
    .where(
      and(eq(bankImportBatches.id, input.batchId), eq(bankImportBatches.companyId, input.companyId))
    );
  if (!batch) throw notFound("IMPORT_BATCH_NOT_FOUND", "Import not found");
  if (batch.status === "undone") throw new DomainError("IMPORT_ALREADY_UNDONE", 409);
  const result = await withLedgerTx(async (tx) => {
    const rows: Array<{ id: string; isReconciled: boolean }> = await tx
      .select({ id: bankTransactions.id, isReconciled: bankTransactions.isReconciled })
      .from(bankTransactions)
      .where(
        and(
          eq(bankTransactions.companyId, input.companyId),
          eq(bankTransactions.importBatchId, batch.id),
          isNull(bankTransactions.deletedAt)
        )
      );
    const removable = rows.filter((r) => !r.isReconciled).map((r) => r.id);
    let removed = 0;
    if (removable.length > 0) {
      const activeMatches: Array<{ id: string }> = await tx
        .select({ id: bankTransactionMatches.bankTransactionId })
        .from(bankTransactionMatches)
        .where(
          and(
            inArray(bankTransactionMatches.bankTransactionId, removable),
            inArray(bankTransactionMatches.status, ["pending", "active"])
          )
        );
      const blocked = new Set(activeMatches.map((m) => m.id));
      const ids = removable.filter((id) => !blocked.has(id));
      if (ids.length > 0) {
        const del = await tx
          .delete(bankTransactions)
          .where(
            and(
              eq(bankTransactions.companyId, input.companyId),
              inArray(bankTransactions.id, ids),
              eq(bankTransactions.isReconciled, false)
            )
          )
          .returning({ id: bankTransactions.id });
        removed = del.length;
      }
    }
    await tx
      .update(bankImportBatches)
      .set({
        status: "undone",
        undoneAt: new Date(),
        undoneBy: input.actorId,
        removedCount: removed,
      })
      .where(eq(bankImportBatches.id, batch.id));
    return { removed, keptReconciled: rows.length - removed };
  });
  const { recordAudit } = await import("./audit.service");
  await recordAudit({
    userId: input.actorId,
    companyId: input.companyId,
    action: "bank.import_undo",
    entityType: "bank_import_batch",
    entityId: batch.id,
    after: result,
    req: input.req,
  });
  return result;
}

/**
 * Opening-balance continuity: the first imported running balance should equal the previous
 * statement's closing balance (or the account opening balance). Returns a warning or null.
 */
export function continuityWarning(input: {
  previousBalanceFils: number | null;
  firstRow: { amountFils: number; balanceFils: number | null } | null;
}): string | null {
  if (input.previousBalanceFils === null || !input.firstRow || input.firstRow.balanceFils === null)
    return null;
  const expected = input.previousBalanceFils + input.firstRow.amountFils;
  if (expected === input.firstRow.balanceFils) return null;
  return `Opening balance does not continue from the previous statement: expected ${fromFils(expected)} after the first row, statement shows ${fromFils(input.firstRow.balanceFils)} (gap ${fromFils(input.firstRow.balanceFils - expected)}).`;
}

/** The last known running balance before the next statement. */
export async function previousClosingBalanceFils(
  companyId: string,
  bankAccountId: string,
  beforeDate?: Date,
  executor: Pick<typeof db, "select"> = db
): Promise<number | null> {
  const [prior] = await executor
    .select({ balance: bankTransactions.balance })
    .from(bankTransactions)
    .where(
      and(
        eq(bankTransactions.companyId, companyId),
        eq(bankTransactions.bankStatementAccountId, bankAccountId),
        isNull(bankTransactions.deletedAt),
        isNotNull(bankTransactions.balance),
        beforeDate ? lt(bankTransactions.transactionDate, beforeDate) : undefined
      )
    )
    .orderBy(desc(bankTransactions.transactionDate), desc(bankTransactions.createdAt))
    .limit(1);
  return prior ? dbFils(prior.balance) : null;
}

// ─── Reconciliation statement (R06-20) ─────────────────────────────────────

export interface StatementItem {
  date: string;
  description: string;
  reference: string | null;
  amountFils: number;
  amount: string;
  source: "gl" | "bank";
  id: string;
}

/**
 * Non-blocking notes on a reconciliation statement (T-546). They never change the difference or
 * the sign-off rule; they explain why a new customer's books may not match the statement.
 */
export interface ReconciliationWarning {
  code: "BANK_OPENING_NOT_IN_LEDGER";
  /** The bank account's statement opening balance (2dp string, in the account currency). */
  amount: string;
  currency: string;
}

export interface ReconciliationStatement {
  companyId: string;
  bankAccountId: string;
  bankAccountName: string;
  glAccountId: string;
  glAccountCode: string;
  currency: string;
  periodStart: string | null;
  periodEnd: string;
  statementClosingBalanceFils: number;
  glBalanceFils: number;
  depositsInTransit: StatementItem[];
  outstandingPayments: StatementItem[];
  unrecordedReceipts: StatementItem[];
  unrecordedPayments: StatementItem[];
  depositsInTransitFils: number;
  outstandingPaymentsFils: number;
  unrecordedReceiptsFils: number;
  unrecordedPaymentsFils: number;
  adjustedBankBalanceFils: number;
  adjustedBookBalanceFils: number;
  differenceFils: number;
  /** Display copies (2dp strings). */
  totals: Record<string, string>;
  /** T-546: non-blocking notes (empty when there is nothing to flag). */
  warnings: ReconciliationWarning[];
  generatedAt: string;
}

/**
 * Statement vs book (R06-20):
 *   adjusted bank = statement closing + deposits in transit - outstanding payments
 *   adjusted book = GL balance + bank receipts not in the books - bank payments not in the books
 *   difference    = adjusted bank - adjusted book (0 when reconciled)
 * Exported for the reports worker.
 */
export async function buildReconciliationStatement(input: {
  companyId: string;
  bankAccountId: string;
  periodEnd: string;
  periodStart?: string | null;
  statementClosingBalanceFils: number;
}): Promise<ReconciliationStatement> {
  const { companyId, bankAccountId, periodEnd } = input;
  if (!UUID_RE.test(bankAccountId))
    throw notFound("BANK_ACCOUNT_NOT_FOUND", "Bank account not found");
  const [ba] = await db
    .select()
    .from(bankAccounts)
    .where(and(eq(bankAccounts.id, bankAccountId), eq(bankAccounts.companyId, companyId)));
  if (!ba) throw notFound("BANK_ACCOUNT_NOT_FOUND", "Bank account not found");
  if (!ba.glAccountId) throw new DomainError("BANK_ACCOUNT_NOT_LINKED", 409);
  const gl = await storage.getAccount(ba.glAccountId, companyId);
  if (!gl) throw notFound("GL_ACCOUNT_NOT_FOUND");

  // Foreign-currency accounts (ba.currency != company base currency) reconcile in the account
  // currency from journal_lines.foreign_debit/foreign_credit, and only when every non-zero line on
  // the bank GL account up to period end carries a foreign amount in that currency. Otherwise the
  // statement cannot be compared with the (account-currency) bank balance and is refused: an
  // AED GL balance is never set against a foreign statement balance.
  const [co] = await db
    .select({ baseCurrency: companies.baseCurrency })
    .from(companies)
    .where(eq(companies.id, companyId));
  const baseCurrency = co?.baseCurrency ?? "AED";
  const isForeign = !!ba.currency && ba.currency !== baseCurrency;
  let glBalanceFils: number;
  let debitExpr = "ROUND(jl.debit * 100)";
  let creditExpr = "ROUND(jl.credit * 100)";
  const dateClause = localDateOnOrBeforeSql("je.date", "$3::date");
  // T-563: FX revaluation, its next-day reversal and undo post base-only lines (no foreign tags)
  // on the foreign bank GL by design; they never touch the account-currency balance, so the
  // foreign check, net and item query skip them (assertGlFitsCurrency exempts them too).
  const fxSourcesSql = FX_REVALUATION_SOURCES.map((x) => `'${x}'`).join(", ");
  const notFxRevalSql = isForeign ? `AND je.source NOT IN (${fxSourcesSql})` : "";
  if (isForeign) {
    const { rows: fxCheck } = await pool.query(
      `SELECT COUNT(*) FILTER (WHERE jl.foreign_currency IS DISTINCT FROM $4
                 OR (jl.debit <> 0 AND COALESCE(jl.foreign_debit, 0) = 0)
                 OR (jl.credit <> 0 AND COALESCE(jl.foreign_credit, 0) = 0))::int AS bad,
              COALESCE(SUM(ROUND(COALESCE(jl.foreign_debit, 0) * 100)), 0)::bigint
                - COALESCE(SUM(ROUND(COALESCE(jl.foreign_credit, 0) * 100)), 0)::bigint AS net
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
        WHERE je.company_id = $1 AND je.status = 'posted' AND jl.account_id = $2
          AND (jl.debit <> 0 OR jl.credit <> 0) AND ${dateClause} ${notFxRevalSql}`,
      [companyId, ba.glAccountId, periodEnd, ba.currency]
    );
    if (Number(fxCheck[0]?.bad ?? 0) > 0) {
      throw new DomainError(
        "FX_RECONCILIATION_UNSUPPORTED",
        409,
        { currency: ba.currency, baseCurrency },
        `Reconciling a ${ba.currency} account needs every ledger line on it to carry a ${ba.currency} amount; some do not, so it cannot be reconciled against the ${ba.currency} statement`
      );
    }
    glBalanceFils = Number(fxCheck[0]?.net ?? 0);
    debitExpr = "ROUND(COALESCE(jl.foreign_debit, 0) * 100)";
    creditExpr = "ROUND(COALESCE(jl.foreign_credit, 0) * 100)";
  } else {
    const { accountTotals } = await import("../reporting");
    const totals = await accountTotals(companyId, { to: periodEnd });
    const t = totals.get(ba.glAccountId);
    glBalanceFils = t ? t.debit - t.credit : 0;
  }

  // GL lines on the bank account up to period end, and the entries cleared by bank lines dated
  // on or before period end.
  const { rows: glRows } = await pool.query(
    `SELECT je.id, ((je.date + interval '4 hours')::date)::text AS d, je.memo, je.reference,
            COALESCE(SUM(${debitExpr}), 0)::bigint - COALESCE(SUM(${creditExpr}), 0)::bigint AS net
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND jl.account_id = $2
        AND ${dateClause} ${notFxRevalSql}
        -- T-563: an opening entry (and the reversal of one) is the books' starting balance, folded
        -- into the statement's opening figure; it is never matched to a bank line, so it is not a
        -- timing item. Known limitation: cheques uncleared at cut-over sit inside the opening
        -- total and cannot be listed here.
        AND NOT ${OPENING_ENTRY_SQL}
      GROUP BY je.id, je.date, je.memo, je.reference`,
    [companyId, ba.glAccountId, periodEnd]
  );
  const { rows: cleared } = await pool.query(
    `SELECT DISTINCT m.journal_entry_id AS id
       FROM bank_transaction_matches m JOIN bank_transactions bt ON bt.id = m.bank_transaction_id
      WHERE m.company_id = $1 AND m.status = 'active' AND m.journal_entry_id IS NOT NULL
        AND bt.transaction_date::date <= $2::date AND bt.deleted_at IS NULL
        -- T-1071: only this bank account's own lines clear its GL lines; a transfer entry matched
        -- by the other account's line is still outstanding here.
        AND (bt.bank_statement_account_id = $3
             OR (bt.bank_statement_account_id IS NULL AND bt.bank_account_id = $4))`,
    [companyId, periodEnd, bankAccountId, ba.glAccountId]
  );
  const clearedIds = new Set((cleared as Array<{ id: string }>).map((r) => r.id));
  // A reversal and its original net to zero: both count as cleared.
  const { rows: revPairs } = await pool.query(
    `SELECT o.id AS original, o.reversed_by_entry_id AS reversal
       FROM journal_entries o
      WHERE o.company_id = $1 AND o.reversed_by_entry_id IS NOT NULL`,
    [companyId]
  );
  const reversalOf = new Map<string, string>();
  for (const r of revPairs as Array<{ original: string; reversal: string }>) {
    reversalOf.set(r.original, r.reversal);
    reversalOf.set(r.reversal, r.original);
  }
  const glIds = new Set((glRows as Array<{ id: string }>).map((r) => r.id));

  const depositsInTransit: StatementItem[] = [];
  const outstandingPayments: StatementItem[] = [];
  for (const r of glRows as Array<{
    id: string;
    d: string;
    memo: string | null;
    reference: string | null;
    net: string;
  }>) {
    const net = Number(r.net);
    if (net === 0 || clearedIds.has(r.id)) continue;
    const pair = reversalOf.get(r.id);
    if (pair && glIds.has(pair) && !clearedIds.has(pair)) continue; // offsetting pair inside the period
    const item: StatementItem = {
      id: r.id,
      date: r.d,
      description: r.memo ?? "",
      reference: r.reference,
      amountFils: Math.abs(net),
      amount: fromFils(Math.abs(net)),
      source: "gl",
    };
    if (net > 0) depositsInTransit.push(item);
    else outstandingPayments.push(item);
  }

  const { rows: bankRows } = await pool.query(
    `SELECT id, transaction_date::date::text AS d, description, reference, amount::text AS amount
       FROM bank_transactions
      WHERE company_id = $1 AND bank_statement_account_id = $2 AND deleted_at IS NULL
        AND excluded_at IS NULL AND is_reconciled = false
        AND transaction_date::date <= $3::date
      ORDER BY transaction_date`,
    [companyId, bankAccountId, periodEnd]
  );
  const unrecordedReceipts: StatementItem[] = [];
  const unrecordedPayments: StatementItem[] = [];
  for (const r of bankRows as Array<{
    id: string;
    d: string;
    description: string;
    reference: string | null;
    amount: string;
  }>) {
    const f = dbFils(r.amount);
    const item: StatementItem = {
      id: r.id,
      date: r.d,
      description: r.description,
      reference: r.reference,
      amountFils: Math.abs(f),
      amount: fromFils(Math.abs(f)),
      source: "bank",
    };
    if (f > 0) unrecordedReceipts.push(item);
    else if (f < 0) unrecordedPayments.push(item);
  }
  const sum = (xs: StatementItem[]) => xs.reduce((s, x) => s + x.amountFils, 0);
  const dit = sum(depositsInTransit);
  const op = sum(outstandingPayments);
  const ur = sum(unrecordedReceipts);
  const up = sum(unrecordedPayments);
  const adjustedBank = input.statementClosingBalanceFils + dit - op;
  const adjustedBook = glBalanceFils + ur - up;
  const difference = adjustedBank - adjustedBook;

  // T-546: bank_accounts.opening_balance is the statement figure only (metadata); the books open
  // only through the opening trial balance / an opening journal. Flag a non-zero figure with no
  // live opening-kind line on the linked GL account. One aggregate, never lines in Node. The
  // presence test ignores currency on purpose: it asks whether the books were opened at all, and
  // the reported amount stays in the account's own currency.
  const warnings: ReconciliationWarning[] = [];
  const openingFils = dbFils(ba.openingBalance);
  if (openingFils !== 0) {
    const { rows: openRows } = await pool.query(
      `SELECT EXISTS (
          SELECT 1 FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
           WHERE je.company_id = $1 AND jl.account_id = $2
             AND je.entry_kind = 'opening' AND je.status = 'posted'
             AND je.reversed_by_entry_id IS NULL
             AND (jl.debit <> 0 OR jl.credit <> 0)) AS present`,
      [companyId, ba.glAccountId]
    );
    if (!openRows[0]?.present) {
      warnings.push({
        code: "BANK_OPENING_NOT_IN_LEDGER",
        amount: fromFils(openingFils),
        currency: ba.currency,
      });
    }
  }
  return {
    companyId,
    bankAccountId,
    bankAccountName: ba.nameEn,
    glAccountId: ba.glAccountId,
    glAccountCode: gl.code,
    currency: ba.currency,
    periodStart: input.periodStart ?? null,
    periodEnd,
    statementClosingBalanceFils: input.statementClosingBalanceFils,
    glBalanceFils,
    depositsInTransit,
    outstandingPayments,
    unrecordedReceipts,
    unrecordedPayments,
    depositsInTransitFils: dit,
    outstandingPaymentsFils: op,
    unrecordedReceiptsFils: ur,
    unrecordedPaymentsFils: up,
    adjustedBankBalanceFils: adjustedBank,
    adjustedBookBalanceFils: adjustedBook,
    differenceFils: difference,
    totals: {
      statementClosingBalance: fromFils(input.statementClosingBalanceFils),
      glBalance: fromFils(glBalanceFils),
      depositsInTransit: fromFils(dit),
      outstandingPayments: fromFils(op),
      unrecordedReceipts: fromFils(ur),
      unrecordedPayments: fromFils(up),
      adjustedBankBalance: fromFils(adjustedBank),
      adjustedBookBalance: fromFils(adjustedBook),
      difference: fromFils(difference),
    },
    warnings,
    generatedAt: new Date().toISOString(),
  };
}

// ─── Statement exports (PDF via pdf-fonts, XLSX/CSV via the generic workbook) ───

export interface StatementExportMeta {
  companyName: string;
  locale: string | null;
  status: string;
  signedOffBy: string | null;
  signedOffAt: string | null;
}

export async function renderReconciliationPdf(
  st: ReconciliationStatement,
  meta: StatementExportMeta
): Promise<Buffer> {
  // @ts-expect-error - pdfkit has no type declarations
  const { default: PDFDocument } = await import("pdfkit");
  const { bilingual, pdfLocale, preparePdfDocument } = await import("./pdf-fonts");
  return new Promise((resolvePdf, reject) => {
    try {
      const doc = new PDFDocument({
        size: "A4",
        margin: 50,
        info: { Title: "Bank reconciliation" },
      });
      preparePdfDocument(doc);
      const chunks: Buffer[] = [];
      doc.on("data", (c: Buffer) => chunks.push(c));
      doc.on("end", () => resolvePdf(Buffer.concat(chunks)));
      doc.on("error", reject);
      const locale = pdfLocale({ locale: meta.locale });
      const L = (en: string, ar: string) => bilingual(locale, en, ar);
      const width = 495;
      doc
        .fontSize(16)
        .font("Helvetica-Bold")
        .text(L("Bank reconciliation statement", "كشف التسوية البنكية"), 50, 50, { width });
      doc.fontSize(10).font("Helvetica");
      doc.text(meta.companyName, { width });
      doc.text(`${st.bankAccountName} — GL ${st.glAccountCode} (${st.currency})`, { width });
      doc.text(
        `${L("Period end", "نهاية الفترة")}: ${st.periodEnd}${st.periodStart ? `  (${L("from", "من")} ${st.periodStart})` : ""}`,
        { width }
      );
      doc.moveDown();
      const row = (label: string, value: string, bold = false) => {
        const y = doc.y;
        doc.font(bold ? "Helvetica-Bold" : "Helvetica").text(label, 50, y, { width: 350 });
        doc.text(value, 410, y, { width: 135, align: "right" });
        doc.y = Math.max(doc.y, y + 14);
      };
      const section = (title: string, items: StatementItem[], total: string) => {
        doc.moveDown(0.5);
        doc.font("Helvetica-Bold").text(title, 50, doc.y, { width });
        for (const it of items.slice(0, 200)) {
          row(`  ${it.date}  ${it.description}`.slice(0, 90), it.amount);
        }
        row(L("Total", "الإجمالي"), total, true);
      };
      const t = st.totals;
      row(L("Balance per bank statement", "الرصيد حسب كشف البنك"), t.statementClosingBalance, true);
      section(
        L("Add: deposits in transit", "يضاف: إيداعات قيد التحصيل"),
        st.depositsInTransit,
        t.depositsInTransit
      );
      section(
        L("Less: outstanding payments", "يطرح: مدفوعات معلقة"),
        st.outstandingPayments,
        t.outstandingPayments
      );
      row(L("Adjusted bank balance", "رصيد البنك المعدل"), t.adjustedBankBalance, true);
      doc.moveDown();
      row(L("Balance per books (GL)", "الرصيد حسب الدفاتر"), t.glBalance, true);
      section(
        L("Add: bank receipts not in books", "يضاف: مقبوضات غير مسجلة"),
        st.unrecordedReceipts,
        t.unrecordedReceipts
      );
      section(
        L("Less: bank payments not in books", "يطرح: مدفوعات غير مسجلة"),
        st.unrecordedPayments,
        t.unrecordedPayments
      );
      row(L("Adjusted book balance", "رصيد الدفاتر المعدل"), t.adjustedBookBalance, true);
      doc.moveDown();
      row(L("Difference", "الفرق"), t.difference, true);
      doc.moveDown();
      doc
        .font("Helvetica")
        .text(
          meta.status === "signed_off"
            ? `${L("Signed off by", "اعتمد بواسطة")}: ${meta.signedOffBy ?? "-"}  ${meta.signedOffAt ?? ""}`
            : L("Draft — not signed off", "مسودة — غير معتمدة"),
          50,
          doc.y,
          { width }
        );
      doc.end();
    } catch (err) {
      reject(err);
    }
  });
}

export function reconciliationSheets(
  st: ReconciliationStatement,
  rec: { status: string; signedOffAt: Date | null }
) {
  const t = st.totals;
  const summary: Array<[string, string]> = [
    ["Balance per bank statement", t.statementClosingBalance],
    ["Add: deposits in transit", t.depositsInTransit],
    ["Less: outstanding payments", t.outstandingPayments],
    ["Adjusted bank balance", t.adjustedBankBalance],
    ["Balance per books (GL)", t.glBalance],
    ["Add: bank receipts not in books", t.unrecordedReceipts],
    ["Less: bank payments not in books", t.unrecordedPayments],
    ["Adjusted book balance", t.adjustedBookBalance],
    ["Difference", t.difference],
    ["Status", rec.status],
    ["Signed off at", rec.signedOffAt ? new Date(rec.signedOffAt).toISOString() : ""],
  ];
  const items = [
    ...st.depositsInTransit.map((i) => ({ ...i, kind: "Deposit in transit" })),
    ...st.outstandingPayments.map((i) => ({ ...i, kind: "Outstanding payment" })),
    ...st.unrecordedReceipts.map((i) => ({ ...i, kind: "Bank receipt not in books" })),
    ...st.unrecordedPayments.map((i) => ({ ...i, kind: "Bank payment not in books" })),
  ];
  return [
    {
      sheetName: "Reconciliation",
      columns: [
        { header: `${st.bankAccountName} ${st.periodEnd}`, key: "label", width: 44 },
        { header: st.currency, key: "value", width: 18 },
      ],
      rows: summary.map(([label, value]) => ({
        label,
        value: /^-?\d+\.\d{2}$/.test(value) ? Number(value) : value,
      })),
    },
    {
      sheetName: "Outstanding items",
      columns: [
        { header: "Type", key: "kind", width: 26 },
        { header: "Date", key: "date", width: 12 },
        { header: "Description", key: "description", width: 44 },
        { header: "Reference", key: "reference", width: 18 },
        { header: "Amount", key: "amount", width: 14 },
      ],
      rows: items.map((i) => ({
        kind: i.kind,
        date: i.date,
        description: i.description,
        reference: i.reference ?? "",
        amount: Number(i.amount),
      })),
    },
  ];
}
