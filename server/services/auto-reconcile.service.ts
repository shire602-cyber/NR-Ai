import type { Request } from "express";
import { storage } from "../storage";
import { pool } from "../db";
import { has } from "../platform/service-registry";
import { PAYABLE_BILL_STATES } from "./bill-posting.service";
import type { BankTransaction, Invoice, Receipt } from "../../shared/schema";
import type { BankCashCandidateEntry } from "../storage/types";
import {
  documentAmountBaseFilsSql,
  payableOpenSql,
  receivableOpenSql,
} from "../reporting/settlement";
import {
  applyMatch,
  dbFils,
  publicErrorMessage,
  type MatchTarget,
} from "./bank-reconciliation.service";

export interface ReconcileMatch {
  bankTransactionId: string;
  matchedType: "journal_entry" | "invoice" | "receipt" | "bill";
  matchedId: string;
  confidence: number;
  matchReason: string;
  // Enriched details for display
  bankDescription?: string;
  bankAmount?: number;
  bankDate?: string;
  matchedDescription?: string;
  matchedAmount?: number;
  matchedDate?: string;
  /**
   * T-429: set on a suggestion for a foreign-currency invoice/bill offered to a base-currency
   * line (the line equals the document's open balance at its booking rate). It is never counted
   * as an auto-match and cannot be applied without the document amount and rate: the UI routes it
   * to the single-document match (POST .../bank-statements/:id/match with amount + exchangeRate).
   * `matchedAmount` is the base-currency figure compared with the line.
   * Applying a flagged suggestion must send amount = documentOpenAmount and exchangeRate =
   * documentBookingRate; without them applyMatch fails with BANK_MATCH_AMOUNT_REQUIRED.
   */
  foreignDocument?: boolean;
  requiresRate?: boolean;
  documentCurrency?: string;
  /** Open balance in the document's own currency. */
  documentOpenAmount?: number;
  /** Booking rate the base-currency figure uses (1 document unit = rate base units). */
  documentBookingRate?: number;
}

export interface AutoReconcileResult {
  matches: ReconcileMatch[];
  autoMatchedCount: number;
  manualReviewCount: number;
  totalUnreconciled: number;
}

/**
 * Extract reference numbers from text: invoice numbers, payment refs, 6+ digit numbers.
 */
function extractReferenceNumbers(text: string): Set<string> {
  const refs = new Set<string>();
  // Patterns: INV-001, RCT-2024-001, PO-123, cheque numbers, 6+ digit numeric refs
  const refPattern = /\b([A-Z]{2,6}[-/]?\d{3,}|\d{6,})\b/gi;
  const matches = text.match(refPattern);
  if (matches) {
    for (const m of matches) refs.add(m.toUpperCase().replace(/[/]/g, "-"));
  }
  return refs;
}

function hasReferenceOverlap(text1: string, text2: string): boolean {
  const refs1 = extractReferenceNumbers(text1);
  if (refs1.size === 0) return false;
  const refs2 = extractReferenceNumbers(text2);
  for (const ref of refs1) {
    if (refs2.has(ref)) return true;
  }
  return false;
}

/**
 * Simple keyword-based text similarity with stop-word filtering.
 * Returns a score from 0 to 1.
 */
function textSimilarity(text1: string, text2: string): number {
  if (!text1 || !text2) return 0;

  const stopWords = new Set([
    "the",
    "a",
    "an",
    "and",
    "or",
    "of",
    "to",
    "in",
    "for",
    "on",
    "at",
    "by",
    "from",
    "with",
    "ltd",
    "llc",
    "fze",
    "pjsc",
    "llp",
    "inc",
    "co",
    "payment",
    "transfer",
    "bank",
    "charge",
    "fee",
    "aed",
  ]);

  const tokenize = (text: string): Set<string> => {
    return new Set(
      text
        .toLowerCase()
        .replace(/[^a-z0-9\s]/g, " ")
        .split(/\s+/)
        .filter((w) => w.length > 2 && !stopWords.has(w))
    );
  };

  const words1 = tokenize(text1);
  const words2 = tokenize(text2);

  if (words1.size === 0 || words2.size === 0) return 0;

  let overlap = 0;
  for (const word of words1) {
    if (words2.has(word)) overlap++;
  }

  return (2 * overlap) / (words1.size + words2.size);
}

function datesWithinDays(date1: Date, date2: Date, days: number): boolean {
  const diffMs = Math.abs(date1.getTime() - date2.getTime());
  const diffDays = diffMs / (1000 * 60 * 60 * 24);
  return diffDays <= days;
}

/**
 * Calculate a confidence score (0-100) for a potential match.
 *
 * Scoring breakdown (max 100):
 *   Amount:      exact=50, within 1%=35, within 5%=15, else reject (score=0)
 *   Date:        same=30, ≤1d=25, ≤3d=15, ≤7d=5
 *   Reference#:  overlap=20
 *   Text sim:    strong(≥50%)=15, partial(≥25%)=10, weak>0=5
 */
function calculateConfidence(
  bankAmount: number,
  candidateAmount: number,
  bankDate: Date,
  candidateDate: Date,
  bankDesc: string,
  candidateDesc: string
): { score: number; reasons: string[] } {
  let score = 0;
  const reasons: string[] = [];

  // Amount matching (gate — if amounts don't match at all, skip)
  if (Math.abs(bankAmount - candidateAmount) < 0.01) {
    score += 50;
    reasons.push("Exact amount match");
  } else if (
    candidateAmount > 0 &&
    Math.abs(bankAmount - candidateAmount) / candidateAmount <= 0.01
  ) {
    score += 35;
    reasons.push("Amount within 1%");
  } else if (
    candidateAmount > 0 &&
    Math.abs(bankAmount - candidateAmount) / candidateAmount <= 0.05
  ) {
    score += 15;
    reasons.push("Amount within 5%");
  } else {
    return { score: 0, reasons: [] };
  }

  // Date proximity
  if (datesWithinDays(bankDate, candidateDate, 0)) {
    score += 30;
    reasons.push("Same date");
  } else if (datesWithinDays(bankDate, candidateDate, 1)) {
    score += 25;
    reasons.push("Within 1 day");
  } else if (datesWithinDays(bankDate, candidateDate, 3)) {
    score += 15;
    reasons.push("Within 3 days");
  } else if (datesWithinDays(bankDate, candidateDate, 7)) {
    score += 5;
    reasons.push("Within 7 days");
  }

  // Reference number overlap (invoice #, cheque #, payment ref)
  if (hasReferenceOverlap(bankDesc, candidateDesc)) {
    score += 20;
    reasons.push("Reference number match");
  }

  // Keyword text similarity
  const similarity = textSimilarity(bankDesc, candidateDesc);
  if (similarity >= 0.5) {
    score += 15;
    reasons.push("Strong description match");
  } else if (similarity >= 0.25) {
    score += 10;
    reasons.push("Partial description match");
  } else if (similarity > 0) {
    score += 5;
    reasons.push("Weak description match");
  }

  return { score: Math.min(score, 100), reasons };
}

// ─── Shared data loading ────────────────────────────────────────────────────

/**
 * Candidate pool (W3-C, R06-03). Journal entries are offered only when they carry a line on the
 * bank line's OWN GL account for the same amount and direction (a cash-side entry that is not
 * already matched). A sales/revenue entry (Dr AR / Cr revenue) never qualifies: the invoice is
 * offered instead, at its unpaid remainder, and matching it records the payment.
 */
interface CandidatePool {
  /**
   * T-120: bank GL account id -> unmatched, live, posted entries with a non-zero net on it whose
   * absolute amount equals some statement line's amount (bounded in SQL, never the whole ledger).
   */
  cashEntries: Map<string, BankCashCandidateEntry[]>;
  invoices: Array<Invoice & { remainingFils: number; openBaseFils: number }>;
  receipts: Receipt[];
  bills: Array<{
    id: string;
    label: string;
    date: Date;
    remainingFils: number;
    /** Open balance in base-currency fils at the bill's booking rate (settlement.ts). */
    openBaseFils: number;
    /** Stored booking rate; null when missing or 0 (a foreign bill with none is not offered). */
    rate: number | null;
    currency: string | null;
  }>;
  /** managed bank account id -> GL account id */
  bankGl: Map<string, string>;
  matchedEntryIds: Set<string>;
  /** Company base currency; a document or bank account with no currency is in it. */
  baseCurrency: string;
  /** managed bank account id -> its currency */
  bankCurrency: Map<string, string>;
}

/**
 * T-419: a document in the bank account's own currency is offered for a line like any other. A
 * base-currency line against a foreign document needs an explicit document-currency amount and
 * rate, which a suggestion cannot supply, so it is only ever a flagged suggestion (T-429,
 * isForeignDocOnBaseLine) and never an auto-match.
 */
function sameCurrency(
  pool: CandidatePool,
  txn: BankTransaction,
  docCurrency: string | null | undefined
): boolean {
  const base = pool.baseCurrency.toUpperCase();
  const bank = (
    (txn.bankStatementAccountId && pool.bankCurrency.get(txn.bankStatementAccountId)) ||
    base
  ).toUpperCase();
  return (docCurrency || base).toUpperCase() === bank;
}

/**
 * T-429: a foreign-currency document against a base-currency bank line. A third-currency line
 * (neither base nor the document's currency) is never offered; the match service refuses it.
 */
function isForeignDocOnBaseLine(
  pool: CandidatePool,
  txn: BankTransaction,
  docCurrency: string | null | undefined
): boolean {
  const base = pool.baseCurrency.toUpperCase();
  const bank = (
    (txn.bankStatementAccountId && pool.bankCurrency.get(txn.bankStatementAccountId)) ||
    base
  ).toUpperCase();
  return bank === base && (docCurrency || base).toUpperCase() !== base;
}

const OPEN_INVOICE_STATUSES = new Set(["sent", "posted", "partial", "overdue"]);

/** The GL account a statement line reconciles against (same rule the matcher applies). */
function bankGlIdFor(txn: BankTransaction, bankGl: Map<string, string>): string | null {
  return (
    (txn.bankStatementAccountId && bankGl.get(txn.bankStatementAccountId)) ||
    txn.bankAccountId ||
    null
  );
}

/**
 * The matcher needs a journal entry only when its net on the line's bank GL account is exactly
 * the line's amount, so the pool is bounded to those GL accounts and amounts. No date window:
 * the matcher scores an exact-amount entry at any date, so a window would change its output.
 */
async function loadCandidatePool(
  companyId: string,
  txns: BankTransaction[]
): Promise<CandidatePool> {
  const [invoices, receipts, managedBankAccounts] = await Promise.all([
    storage.getInvoicesByCompanyId(companyId),
    storage.getReceiptsByCompanyId(companyId),
    storage.getBankAccountsByCompanyId(companyId),
  ]);
  const bankGl = new Map<string, string>();
  const bankCurrency = new Map<string, string>();
  for (const b of managedBankAccounts) {
    if (b.glAccountId) bankGl.set(b.id, b.glAccountId);
    if (b.currency) bankCurrency.set(b.id, b.currency);
  }
  const company = await storage.getCompany(companyId);
  const baseCurrency =
    (company as { baseCurrency?: string | null } | undefined)?.baseCurrency || "AED";

  const glIds = new Set<string>();
  const amounts = new Set<number>();
  for (const txn of txns) {
    const gl = bankGlIdFor(txn, bankGl);
    if (!gl) continue;
    glIds.add(gl);
    amounts.add(dbFils(Math.abs(txn.amount)));
  }
  const cashEntries = new Map<string, BankCashCandidateEntry[]>();
  for (const row of await storage.getBankCashCandidateEntries(
    companyId,
    [...glIds],
    [...amounts]
  )) {
    const list = cashEntries.get(row.accountId) ?? [];
    list.push(row);
    cashEntries.set(row.accountId, list);
  }

  // Remaining balance under the one settlement rule (server/reporting/settlement.ts, D5c):
  // payments, issued credit notes and applied customer credits.
  // The open balance is computed once per invoice (LATERAL) and the base figure derives from it;
  // only invoices in an open status are read.
  const { rows: openRows } = await pool.query(
    `SELECT i.id, o.bal::text AS open,
            ${documentAmountBaseFilsSql("o.bal", "i")}::text AS open_base
       FROM invoices i
      CROSS JOIN LATERAL (SELECT ${receivableOpenSql("i")} AS bal) o
      WHERE i.company_id = $1 AND i.status = ANY($2::text[])
        AND COALESCE(i.invoice_type, 'invoice') <> 'credit_note'`,
    [companyId, [...OPEN_INVOICE_STATUSES]]
  );
  const open = new Map<string, number>(
    (openRows as Array<{ id: string; open: string; open_base: string }>).map((r) => [
      r.id,
      dbFils(r.open),
    ])
  );
  const openBase = new Map<string, number>(
    (openRows as Array<{ id: string; open: string; open_base: string }>).map((r) => [
      r.id,
      Number(r.open_base),
    ])
  );
  const openInvoices = invoices
    .filter((inv) => OPEN_INVOICE_STATUSES.has(inv.status) && inv.invoiceType !== "credit_note")
    .map((inv) => ({
      ...inv,
      remainingFils: open.get(inv.id) ?? 0,
      openBaseFils: openBase.get(inv.id) ?? 0,
    }))
    .filter((inv) => inv.remainingFils > 0);

  let bills: CandidatePool["bills"] = [];
  if (has("bills.recordPayment")) {
    const { rows } = await pool.query(
      `SELECT vendor_bills.id, COALESCE(bill_number, '') AS bill_number, vendor_name, bill_date,
              currency, NULLIF(exchange_rate, 0)::float8 AS rate,
              o.bal::text AS remaining,
              ${documentAmountBaseFilsSql("o.bal", "vendor_bills")}::text AS remaining_base
         FROM vendor_bills
        CROSS JOIN LATERAL (SELECT ${payableOpenSql("vendor_bills")} AS bal) o
        WHERE company_id = $1 AND status = ANY($2::text[])`,
      // Only bills a payment can be recorded against (approved / overdue / partial): a bill
      // still pending approval is not a payable yet, and applying it would 409 BILL_NOT_PAYABLE.
      [companyId, [...PAYABLE_BILL_STATES]]
    );
    bills = (
      rows as Array<{
        id: string;
        bill_number: string;
        vendor_name: string;
        bill_date: Date;
        currency: string | null;
        rate: number | null;
        remaining: string;
        remaining_base: string;
      }>
    )
      .map((b) => ({
        id: b.id,
        label: `Bill ${b.bill_number} ${b.vendor_name}`.trim(),
        date: new Date(b.bill_date),
        remainingFils: dbFils(b.remaining),
        openBaseFils: Number(b.remaining_base),
        rate: b.rate !== null && Number(b.rate) > 0 ? Number(b.rate) : null,
        currency: b.currency,
      }))
      .filter((b) => b.remainingFils > 0);
  }

  const { rows: matchedRows } = await pool.query(
    `SELECT DISTINCT journal_entry_id FROM bank_transaction_matches
      WHERE company_id = $1 AND status IN ('active', 'pending') AND journal_entry_id IS NOT NULL`,
    [companyId]
  );
  const matchedEntryIds = new Set(
    (matchedRows as Array<{ journal_entry_id: string }>).map((r) => r.journal_entry_id)
  );

  return {
    cashEntries,
    invoices: openInvoices,
    receipts,
    bills,
    bankGl,
    matchedEntryIds,
    baseCurrency,
    bankCurrency,
  };
}

function iso(d: Date | string): string {
  return d instanceof Date ? d.toISOString() : String(d);
}

/**
 * Find the best match candidates for a single bank transaction.
 * Returns up to `limit` matches sorted by confidence descending.
 */
function matchTransaction(
  txn: BankTransaction,
  pool: CandidatePool,
  usedCandidates?: Set<string>,
  limit = 5
): ReconcileMatch[] {
  const bankAmount = Math.abs(txn.amount);
  const bankFils = dbFils(bankAmount);
  const bankDate = new Date(txn.transactionDate);
  const bankDesc = txn.description + (txn.reference ? " " + txn.reference : "");
  const isCredit = txn.amount > 0;
  const bankGlId = bankGlIdFor(txn, pool.bankGl);

  const candidates: ReconcileMatch[] = [];
  const base = {
    bankTransactionId: txn.id,
    bankDescription: txn.description,
    bankAmount: txn.amount,
    bankDate: iso(txn.transactionDate),
  };

  // Cash-side journal entries on this bank's GL account, same direction and exact amount.
  if (bankGlId) {
    for (const entry of pool.cashEntries.get(bankGlId) ?? []) {
      const key = `je-${entry.entryId}`;
      if (usedCandidates?.has(key) || pool.matchedEntryIds.has(entry.entryId)) continue;
      const net = entry.netFils;
      if (net === 0 || (isCredit ? net <= 0 : net >= 0) || Math.abs(net) !== bankFils) continue;
      const description = entry.memo || entry.entryNumber;
      const { score, reasons } = calculateConfidence(
        bankAmount,
        Math.abs(net) / 100,
        bankDate,
        new Date(entry.date),
        bankDesc,
        description
      );
      if (score > 0) {
        candidates.push({
          ...base,
          matchedType: "journal_entry",
          matchedId: entry.entryId,
          confidence: score,
          matchReason: [...reasons, "Entry on this bank account"].join("; "),
          matchedDescription: description,
          matchedAmount: Math.abs(net) / 100,
          matchedDate: iso(entry.date),
        });
      }
    }
  }

  // Open invoices at their unpaid remainder (money in).
  if (isCredit) {
    for (const inv of pool.invoices) {
      const key = `inv-${inv.id}`;
      if (usedCandidates?.has(key)) continue;
      const sameCcy = sameCurrency(pool, txn, inv.currency);
      const foreign = !sameCcy && isForeignDocOnBaseLine(pool, txn, inv.currency);
      if (!sameCcy && !foreign) continue;
      // T-429: a foreign document is offered only when its open balance at the booking rate is
      // exactly the line (no 1%/5% tolerance: the match service demands the exact figure).
      if (foreign && inv.openBaseFils !== bankFils) continue;
      // No stored booking rate (null or 0): the base figure would silently use rate 1.
      if (foreign && !(Number(inv.exchangeRate) > 0)) continue;
      const invDesc = `Invoice ${inv.number} ${inv.customerName || ""}`.trim();
      const remaining = (foreign ? inv.openBaseFils : inv.remainingFils) / 100;
      const { score, reasons } = calculateConfidence(
        bankAmount,
        remaining,
        bankDate,
        new Date(inv.date),
        bankDesc,
        invDesc
      );
      if (score > 0) {
        candidates.push({
          ...base,
          matchedType: "invoice",
          matchedId: inv.id,
          confidence: score,
          matchReason: reasons.join("; "),
          matchedDescription: invDesc,
          matchedAmount: remaining,
          matchedDate: iso(inv.date),
          ...(foreign
            ? {
                foreignDocument: true,
                requiresRate: true,
                documentCurrency: (inv.currency || "").toUpperCase(),
                documentOpenAmount: inv.remainingFils / 100,
                documentBookingRate: Number(inv.exchangeRate),
              }
            : {}),
        });
      }
    }
  }

  if (!isCredit) {
    // Open vendor bills (only when the bill payment service is available).
    for (const bill of pool.bills) {
      const key = `bill-${bill.id}`;
      if (usedCandidates?.has(key)) continue;
      const sameCcy = sameCurrency(pool, txn, bill.currency);
      const foreign = !sameCcy && isForeignDocOnBaseLine(pool, txn, bill.currency);
      if (!sameCcy && !foreign) continue;
      if (foreign && bill.openBaseFils !== bankFils) continue;
      if (foreign && bill.rate === null) continue;
      const remaining = (foreign ? bill.openBaseFils : bill.remainingFils) / 100;
      const { score, reasons } = calculateConfidence(
        bankAmount,
        remaining,
        bankDate,
        bill.date,
        bankDesc,
        bill.label
      );
      if (score > 0) {
        candidates.push({
          ...base,
          matchedType: "bill",
          matchedId: bill.id,
          confidence: score,
          matchReason: reasons.join("; "),
          matchedDescription: bill.label,
          matchedAmount: remaining,
          matchedDate: bill.date.toISOString(),
          ...(foreign
            ? {
                foreignDocument: true,
                requiresRate: true,
                documentCurrency: (bill.currency || "").toUpperCase(),
                documentOpenAmount: bill.remainingFils / 100,
                documentBookingRate: bill.rate ?? undefined,
              }
            : {}),
        });
      }
    }

    // Posted receipts paid from this bank account.
    for (const receipt of pool.receipts) {
      const key = `rcpt-${receipt.id}`;
      if (usedCandidates?.has(key)) continue;
      if (!receipt.posted || !receipt.journalEntryId) continue;
      if (pool.matchedEntryIds.has(receipt.journalEntryId)) continue;
      if (bankGlId && receipt.paymentAccountId && receipt.paymentAccountId !== bankGlId) continue;
      if (!receipt.amount || receipt.amount <= 0) continue;
      if (!sameCurrency(pool, txn, receipt.currency)) continue;
      const rcptDate = receipt.date ? new Date(receipt.date) : new Date(receipt.createdAt);
      const rcptDesc = `${receipt.merchant || ""} ${receipt.category || ""}`.trim();
      const receiptGross = receipt.amount + (receipt.vatAmount || 0);
      const { score, reasons } = calculateConfidence(
        bankAmount,
        receiptGross,
        bankDate,
        rcptDate,
        bankDesc,
        rcptDesc
      );
      if (score > 0) {
        candidates.push({
          ...base,
          matchedType: "receipt",
          matchedId: receipt.id,
          confidence: score,
          matchReason: reasons.join("; "),
          matchedDescription: rcptDesc || "Receipt",
          matchedAmount: receiptGross,
          matchedDate: rcptDate.toISOString(),
        });
      }
    }
  }

  // A flagged foreign document is never ahead of an applicable candidate, whatever its score, so
  // it cannot take the single scan slot (limit 1) or the top of the dialog list.
  candidates.sort(
    (a, b) =>
      Number(!!a.foreignDocument) - Number(!!b.foreignDocument) || b.confidence - a.confidence
  );
  return candidates.slice(0, limit);
}

// ─── Public API ────────────────────────────────────────────────────────────

/**
 * Find the best match candidates for a single bank transaction (for the match dialog).
 */
export async function getSuggestionsForTransaction(
  companyId: string,
  transactionId: string,
  limit = 5
): Promise<ReconcileMatch[]> {
  const txn = await storage.getBankTransactionById(transactionId, companyId);
  if (!txn) return [];

  const pool = await loadCandidatePool(companyId, [txn]);
  return matchTransaction(txn, pool, undefined, limit);
}

const PREFIX: Record<ReconcileMatch["matchedType"], string> = {
  journal_entry: "je",
  invoice: "inv",
  receipt: "rcpt",
  bill: "bill",
};

/**
 * Scan all unreconciled bank transactions and find their best matches. Read-only: nothing is
 * reconciled until the user applies a suggestion.
 */
export async function autoReconcileTransactions(companyId: string): Promise<AutoReconcileResult> {
  const unreconciledTxns = await storage.getUnreconciledBankTransactions(companyId);
  const pool = await loadCandidatePool(companyId, unreconciledTxns);

  const matches: ReconcileMatch[] = [];
  const matchedCandidates = new Set<string>();
  const AUTO_MATCH_THRESHOLD = 75;

  for (const txn of unreconciledTxns) {
    const candidates = matchTransaction(txn, pool, matchedCandidates, 1);
    if (candidates.length > 0) {
      const best = candidates[0];
      matches.push(best);
      matchedCandidates.add(`${PREFIX[best.matchedType]}-${best.matchedId}`);
    }
  }

  matches.sort((a, b) => b.confidence - a.confidence);

  return {
    matches,
    // T-429: a flagged foreign-document suggestion is never an auto-match, whatever its score.
    autoMatchedCount: matches.filter(
      (m) => m.confidence >= AUTO_MATCH_THRESHOLD && !m.foreignDocument
    ).length,
    manualReviewCount: matches.filter(
      (m) => m.confidence > 0 && (m.confidence < AUTO_MATCH_THRESHOLD || m.foreignDocument)
    ).length,
    totalUnreconciled: unreconciledTxns.length,
  };
}

/**
 * Apply a set of reconciliation matches through the one match service (R06-05): invoices record
 * a payment, journals must be cash-side, every apply is conditional on the line being
 * unreconciled and checks the period lock. Errors carry a code and a message, never SQL (R06-16).
 */
export async function applyReconcileMatches(
  companyId: string,
  matchIds: { bankTransactionId: string; matchedType: string; matchedId: string }[],
  userId: string,
  req?: Request
): Promise<{
  applied: number;
  skipped: number;
  errors: string[];
  results: Array<{ bankTransactionId: string; status: string; code?: string; message?: string }>;
}> {
  let applied = 0;
  let skipped = 0;
  const errors: string[] = [];
  const results: Array<{
    bankTransactionId: string;
    status: string;
    code?: string;
    message?: string;
  }> = [];

  for (const match of matchIds) {
    const type = match.matchedType === "journal_entry" ? "journal" : match.matchedType;
    const target: MatchTarget =
      type === "invoice"
        ? { kind: "invoice", id: match.matchedId }
        : type === "bill"
          ? { kind: "bill", id: match.matchedId }
          : type === "receipt"
            ? { kind: "receipt", id: match.matchedId }
            : { kind: "journal", id: match.matchedId };
    try {
      const r = await applyMatch({
        companyId,
        transactionId: match.bankTransactionId,
        actorId: userId,
        target,
        req,
      });
      if (r.status === "replayed") skipped++;
      else applied++;
      results.push({ bankTransactionId: match.bankTransactionId, status: r.status });
    } catch (err) {
      const e = publicErrorMessage(err);
      if (e.code === "ALREADY_RECONCILED") skipped++;
      errors.push(`Failed to reconcile ${match.bankTransactionId}: ${e.message}`);
      results.push({ bankTransactionId: match.bankTransactionId, status: "error", ...e });
    }
  }

  return { applied, skipped, errors, results };
}
