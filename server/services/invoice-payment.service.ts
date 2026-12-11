// Invoice payments and customer credits (W3-A: R03-05, R03-08, R03-13, R03-21).
//
// * recordInvoicePayment — the ONE way to settle an invoice with cash. The
//   payment account must be a cash or bank account (sub_type cash | bank,
//   else 422); the payment date is the journal date; posting goes through the
//   ledger kernel inside storage.recordInvoicePayment's row-locked transaction.
//   Registered as the "invoices.recordPayment" service so other modules (bank
//   matching, online payments) settle through it without importing routes.
// * Customer credits — money owed TO a customer (a credit note on a paid
//   invoice, or an overpayment). A credit is either applied to another open
//   invoice of the same currency or refunded through a cash/bank account.
//   Both post through the kernel; a rate difference is realised FX.
//
// A-B1 (kept): the old Stripe helpers marked invoices paid with a plain column
// write and no journal. Online payment, when built, must call this service.

import { journalLine, journalMemo } from "@shared/journal-memo";
import { uaeToday } from "@shared/uae-date";
import { and, desc, eq, ilike, inArray, isNull, ne, or, sql } from "drizzle-orm";
import { db } from "../db";
import {
  accounts,
  auditLogs,
  badDebtReliefClaims,
  bankTransactionMatches,
  bankTransactions,
  customerCreditAllocations,
  customerCredits,
  invoicePayments,
  invoices,
  journalEntries,
  type CustomerCredit,
  type Invoice,
  type BankTransaction,
} from "../../shared/schema";
import { storage } from "../storage";
import { DomainError } from "../errors";
import { hasParty, partiesMatch, type PartyRef } from "./credit-party";
import {
  documentCurrency,
  isForeignCurrency,
  loadBaseCurrency,
  postJournal,
  resolveUndatedReversalDate,
  reverseEntry,
  withLedgerTx,
  type LedgerTx,
  type PostJournalLineInput,
} from "../ledger";
import { ledgerQueryable } from "../ledger/tx";
import { assertInvoicePaymentTaxPointOpen } from "../ledger/vat-lock";
import { capApplyArBaseFils, loadInvoiceArResidual } from "./invoice-ar-residual";
import { lockPeriodPolicy } from "./period-lock.service";
import type { undoReliefRecoveryOnPayment } from "../tax/vat-adjustments.service";
import { fromFils, toFils } from "../../shared/money";
import { emitDomainEvent, trackDomainEventWork } from "../platform/domain-events";
import { has, provide, resolve } from "../platform/service-registry";
import { createLogger } from "../config/logger";
import {
  getArAccount,
  getFxAccounts,
  invoiceOpenFils,
  invoiceRate,
  lockInvoice,
  refreshSettlementStatus,
  toBase,
} from "./invoice-posting.service";
import { PAYMENT_REVERSAL_METHOD } from "../reporting/settlement";
import { isTerminal } from "./invoice-state-machine";
import {
  CUSTOMER_DEPOSIT_SOURCE,
  depositConsumptionLines,
  syncDepositStatus,
} from "./customer-deposits.service";
import { getRate } from "./fx/rates";
import { assertNotesNotKeyShaped, findKeyedPayment } from "./invoice-payment-idempotency";
import {
  ALLOWANCE_FOR_DOUBTFUL_DEBTS_CODE,
  allowanceForDoubtfulDebtsFils,
} from "../reporting/ifrs-adjustments";
import { bankCurrencyOf, bankRateOn, cashLegFor } from "./fx/bank-currency";

const log = createLogger("invoice-payment");

export const PAYMENT_ACCOUNT_SUB_TYPES = ["cash", "bank"] as const;

/** 422 unless the account is an active cash/bank account of the company. */
export async function assertCashOrBankAccount(
  companyId: string,
  accountId: string,
  executor: LedgerTx = db
): Promise<typeof accounts.$inferSelect> {
  const [acct] = await executor
    .select()
    .from(accounts)
    .where(and(eq(accounts.id, accountId), eq(accounts.companyId, companyId)));
  if (!acct) {
    throw new DomainError(
      "PAYMENT_ACCOUNT_NOT_FOUND",
      422,
      { accountId },
      "Invalid payment account"
    );
  }
  if (
    acct.type !== "asset" ||
    !(PAYMENT_ACCOUNT_SUB_TYPES as readonly string[]).includes(String(acct.subType)) ||
    !acct.isActive ||
    acct.isArchived
  ) {
    throw new DomainError(
      "PAYMENT_ACCOUNT_NOT_CASH_OR_BANK",
      422,
      { accountId, code: acct.code, subType: acct.subType },
      "Payment account must be an active cash or bank account (sub-type cash or bank)."
    );
  }
  return acct;
}

export interface RecordPaymentInput {
  invoiceId: string;
  companyId: string;
  amount: number;
  date: Date;
  method?: string;
  reference?: string | null;
  notes?: string | null;
  paymentAccountId: string;
  /** AED per unit of the invoice currency on the payment date (realised FX). */
  paymentExchangeRate?: number | null;
  createdBy: string;
  /** Explicit null when the payment was received without an acting staff user. */
  actorUserId?: string | null;
  allowCredit?: boolean;
  /** T-646: dedupe key; a repeat for the same company + invoice replays the stored receipt. */
  idempotencyKey?: string | null;
  /** T-757: payment-account repair re-records under the key it moved: skip the replay lookup. */
  idempotencyReclass?: boolean;
  /** T-757: reason appended to the journal memo (the receipt notes hold the key). */
  journalNote?: string | null;
  /** Internal: the caller runs the after-payment work (relief reversal, events) itself. */
  deferAfterPayment?: boolean;
  /**
   * WQ1: run inside the caller's ledger transaction (one receipt over several invoices, a cash
   * sale). Reads see the caller's uncommitted rows; events fire after the caller commits.
   */
  tx?: LedgerTx;
}

/**
 * Settle an invoice (backward compatible with storage.recordInvoicePayment's
 * result). Emits payment.received and, when fully settled, invoice.paid after
 * the commit.
 */
export async function recordInvoicePayment(input: RecordPaymentInput) {
  const exec: LedgerTx = input.tx ?? db;
  // One Dubai business day for the journal, the FX rate, the bank rate and any write-off
  // reinstatement; the invoice_payments row keeps the raw instant.
  const paymentDay = uaeToday(input.date);
  const loadInvoice = async (): Promise<Invoice | undefined> => {
    if (!input.tx) return storage.getInvoice(input.invoiceId, input.companyId);
    const [row] = await exec
      .select()
      .from(invoices)
      .where(and(eq(invoices.id, input.invoiceId), eq(invoices.companyId, input.companyId)));
    return row as Invoice | undefined;
  };
  const invoice = await loadInvoice();
  if (!invoice) throw new DomainError("INVOICE_NOT_FOUND", 404, undefined, "Invoice not found");
  if (!input.idempotencyKey) assertNotesNotKeyShaped(input.notes);
  // T-646: a repeat of a keyed request replays before any write-off reinstatement or state check
  // (the invoice may be fully paid by now); storage re-checks under the invoice lock for races.
  if (input.idempotencyKey && !input.idempotencyReclass) {
    const replay = await findKeyedPayment(exec, {
      companyId: input.companyId,
      invoiceId: input.invoiceId,
      idempotencyKey: input.idempotencyKey,
      amount: input.amount,
      paymentAccountId: input.paymentAccountId,
    });
    if (replay) return { ...replay, idempotentReplay: true as const };
  }
  if (
    [WRITE_OFF_METHOD, WRITE_OFF_REINSTATEMENT_METHOD, PAYMENT_REVERSAL_METHOD].includes(
      (input.method ?? "").toLowerCase()
    )
  ) {
    throw new DomainError(
      "PAYMENT_METHOD_RESERVED",
      422,
      { method: input.method },
      "Use the write-off action to write off a receivable."
    );
  }
  // A3 (H1): a receipt on a written-off invoice first reinstates the write-off (bad debt
  // recovered: Dr A/R / Cr bad-debt expense), then settles as an ordinary payment.
  if (
    !input.tx &&
    invoice.invoiceType !== "credit_note" &&
    ["paid", "partial"].includes(invoice.status)
  ) {
    const target = invoice;
    const { written, open } = await withLedgerTx(async (tx) => ({
      written: await invoiceWrittenOffFils(tx, target.companyId, target.id),
      open: await invoiceOpenFils(tx, target),
    }));
    const wanted = toFils(input.amount, { rounding: "halfUp" });
    if (written > 0 && wanted > open) {
      // The reinstatement and the receipt commit or roll back together: a refused receipt
      // (overpayment, bad account, no rate) must leave the write-off as it was (T-1122).
      const settled: Awaited<ReturnType<typeof storage.recordInvoicePayment>> = await withLedgerTx(
        async (tx) => {
          await reinstateWriteOffs({
            companyId: input.companyId,
            invoiceId: target.id,
            date: paymentDay,
            reason: "Bad debt recovered: payment received",
            userId: input.createdBy,
            neededFils: wanted,
            tx,
          });
          return (await recordInvoicePayment({
            ...input,
            tx,
            deferAfterPayment: true,
          })) as Awaited<ReturnType<typeof storage.recordInvoicePayment>>;
        }
      );
      if ("idempotentReplay" in settled && settled.idempotentReplay) return settled;
      const relief = await afterPaymentRecorded(input, settled, wanted);
      return relief ? { ...settled, badDebtReliefReversal: relief } : settled;
    }
  }
  if (invoice.invoiceType === "credit_note") {
    throw new DomainError(
      "CANNOT_PAY_CREDIT_NOTE",
      422,
      undefined,
      "A credit note cannot be paid; refund its customer credit instead."
    );
  }
  if (invoice.status === "draft") {
    throw new DomainError(
      "INVOICE_NOT_ISSUED",
      422,
      undefined,
      "Issue the invoice before recording a payment."
    );
  }
  if (isTerminal(invoice.status)) {
    throw new DomainError(
      "INVOICE_TERMINAL",
      422,
      undefined,
      `Cannot record payment on ${invoice.status} invoice`
    );
  }
  const acct = await assertCashOrBankAccount(input.companyId, input.paymentAccountId, exec);
  // R03-22: a foreign invoice settles at the payment-date rate (company rate,
  // then system rate via fx.getRate) so realised FX is booked; with no rate on
  // file it settles at the invoice rate (no FX), as before.
  let paymentExchangeRate = input.paymentExchangeRate ?? null;
  const baseCurrency = await loadBaseCurrency(input.companyId, input.tx);
  const currency = documentCurrency(invoice.currency, baseCurrency);
  if (!paymentExchangeRate && currency !== baseCurrency) {
    try {
      const r = await getRate(input.companyId, currency, baseCurrency, paymentDay, {
        tx: input.tx,
      });
      if (!r.stale) paymentExchangeRate = r.rate;
    } catch {
      paymentExchangeRate = null;
    }
  }
  const receivableAccountId = await getArAccount(exec, input.companyId);
  // A2 (C4, IAS 21): a bank account holds only its own currency. Receipts into a base-currency
  // account carry no foreign tag; into a third-currency account they are converted explicitly.
  const bankCur =
    (await bankCurrencyOf(input.companyId, input.paymentAccountId, ledgerQueryable(input.tx))) ??
    baseCurrency;
  const cashLeg =
    bankCur === baseCurrency
      ? { currency: null, rate: null }
      : bankCur === currency
        ? { currency: bankCur, rate: null }
        : {
            currency: bankCur,
            rate: await bankRateOn(
              input.companyId,
              bankCur,
              baseCurrency,
              paymentDay,
              currency,
              input.tx
            ),
          };
  let result;
  try {
    result = await storage.recordInvoicePayment({
      invoiceId: input.invoiceId,
      companyId: input.companyId,
      amount: input.amount,
      date: input.date,
      method: input.method || "bank",
      reference: input.reference ?? null,
      notes: input.notes ?? null,
      paymentAccountId: input.paymentAccountId,
      paymentAccountCurrency: (acct as { currency?: string | null }).currency ?? null,
      paymentExchangeRate,
      cashLeg,
      receivableAccountId,
      createdBy: input.createdBy,
      allowCredit: input.allowCredit === true,
      idempotencyKey: input.idempotencyKey ?? null,
      idempotencyReclass: input.idempotencyReclass === true,
      journalNote: input.journalNote ?? null,
      ...(input.tx ? { tx: input.tx } : {}),
    });
  } catch (err) {
    const e = err as { code?: string; message?: string; details?: unknown };
    if (
      e?.code &&
      [
        "PAYMENT_EXCEEDS_BALANCE",
        "OVERPAYMENT",
        "INVOICE_TERMINAL",
        "CURRENCY_MISMATCH",
        "CUSTOMER_CREDIT_ACCOUNT_MISSING",
        "REALISED_FX_ACCOUNT_MISSING",
      ].includes(e.code)
    ) {
      throw new DomainError(e.code, 422, e.details, e.message);
    }
    if (e?.code === "INVOICE_NOT_FOUND") throw new DomainError("INVOICE_NOT_FOUND", 404);
    throw err;
  }
  // T-646: the storage layer replayed a keyed repeat that raced the first request: nothing new
  // was written, so no events fire.
  if ("idempotentReplay" in result && result.idempotentReplay) return result;
  const amountFils = toFils(input.amount, { rounding: "halfUp" });
  if (input.tx && input.deferAfterPayment) return result;
  if (input.tx) {
    // WQ1: inside a caller's transaction the events wait for its commit. A new cash sale or an
    // open invoice has no bad-debt relief to reverse (relief needs a written-off, overdue debt);
    // the relief check still runs after the commit.
    const settled = result;
    await withLedgerTx(async (_tx, hooks) => {
      // Tracked work: drainDomainEvents waits for the VAT lookup and the emitted handlers.
      hooks.afterCommit(() => {
        trackDomainEventWork(() => afterPaymentRecorded(input, settled, amountFils));
      });
    }, input.tx);
    return result;
  }
  const relief = await afterPaymentRecorded(input, result, amountFils);
  return relief ? { ...result, badDebtReliefReversal: relief } : result;
}

/** Bad-debt relief reversal (C2 NL8) and the payment.received / invoice.paid events. */
async function afterPaymentRecorded(
  input: RecordPaymentInput,
  result: { payment: { id: string }; invoice: Invoice },
  amountFils: number
) {
  // C2 (NL8): reverse any bad-debt relief claimed on this invoice now (Art. 64(3)), so the VAT
  // return is right as soon as the receipt is; a failure is returned, not only logged.
  let badDebtReliefReversal:
    | { status: "reversed"; claimId: string; date: string; remainingVatFils: number }
    | { status: "failed"; code: string; message: string }
    | null = null;
  if (has("vat.reverseReliefOnPayment")) {
    try {
      const r = await resolve<ReverseReliefOnPayment>("vat.reverseReliefOnPayment")({
        companyId: input.companyId,
        invoiceId: input.invoiceId,
        paymentId: result.payment.id,
        actorUserId: input.createdBy,
      });
      if (r) {
        badDebtReliefReversal = {
          status: "reversed",
          claimId: r.claimId,
          date: r.date,
          remainingVatFils: r.remainingVatFils,
        };
      }
    } catch (err) {
      const e = err as { code?: string; message?: string };
      badDebtReliefReversal = {
        status: "failed",
        code: e?.code ?? "BAD_DEBT_RELIEF_REVERSAL_FAILED",
        message: e?.message ?? "The bad-debt relief could not be reversed",
      };
      log.error({ err, invoiceId: input.invoiceId }, "bad-debt relief reversal on payment failed");
    }
  }
  const actorUserId = input.actorUserId === undefined ? input.createdBy : input.actorUserId;
  emitDomainEvent("payment.received", {
    companyId: input.companyId,
    entityId: result.payment.id,
    invoiceId: input.invoiceId,
    amountFils,
    actorUserId,
  });
  if (result.invoice.status === "paid") {
    emitDomainEvent("invoice.paid", {
      companyId: input.companyId,
      entityId: input.invoiceId,
      amountFils: toFils(result.invoice.total, { rounding: "halfUp" }),
      actorUserId,
    });
  }
  return badDebtReliefReversal;
}

type ReverseReliefOnPayment = (p: {
  companyId: string;
  invoiceId: string;
  paymentId: string;
  actorUserId?: string | null;
}) => Promise<{ claimId: string; date: string; remainingVatFils: number } | null>;

export type RecordInvoicePaymentService = typeof recordInvoicePayment;

export interface ReverseInvoicePaymentInput {
  companyId: string;
  paymentId: string;
  actorId: string;
  reason: string;
  /**
   * Reversal date (default: the kernel's rule, the original date if its period is open). Ignored
   * when the payment's journal is already reversed: the existing reversal fixes the day.
   */
  date?: string | null;
  /** Run inside the caller's ledger transaction (bank unmatch, compensation). */
  tx?: LedgerTx;
  /** Validate a stored bank allocation again after obtaining the payment lock. */
  expectedAllocation?: {
    matchId: string;
    bankTransactionId: string;
    invoiceId: string;
    journalEntryId: string;
    /** The bank unmatch caller holds the bank line lock and can unlink externally owned payments. */
    legacyUnmatch?: boolean;
  };
}

function reversalReviewRequired(): DomainError {
  return new DomainError(
    "PAYMENT_REVERSAL_REVIEW_REQUIRED",
    409,
    undefined,
    "Review the payment and journal links before reversing this transaction."
  );
}

function auditObject(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function legacyAuditDetails(value: string | null): Record<string, unknown> | undefined {
  if (!value) return undefined;
  try {
    return auditObject(JSON.parse(value));
  } catch {
    return undefined;
  }
}

function auditIdEquals(value: unknown, id: string | null): boolean {
  return id !== null && typeof value === "string" && value.toLowerCase() === id;
}

/**
 * The historical bank audit identifies the invoice, while multiple installments can
 * have different payments and journals. Review a different line only when its audit
 * explicitly references this payment or journal.
 */
async function assertLegacyPaymentLink(
  tx: LedgerTx,
  payment: typeof invoicePayments.$inferSelect,
  bank: BankTransaction
): Promise<void> {
  const { id, companyId, invoiceId, journalEntryId } = payment;
  if (
    !journalEntryId ||
    !bank.isReconciled ||
    bank.matchStatus !== "matched" ||
    bank.matchedInvoiceId !== invoiceId ||
    bank.matchedJournalEntryId !== journalEntryId ||
    bank.matchedReceiptId !== null ||
    (bank.matchedType && bank.matchedType !== "invoice")
  )
    throw reversalReviewRequired();

  // Audit rows can survive their original bank transactions. Scope to the bank
  // audit itself and use exact parsed IDs after narrowing the text search.
  const audits = await tx
    .select({ resourceId: auditLogs.resourceId, details: auditLogs.details })
    .from(auditLogs)
    .where(
      and(
        or(eq(auditLogs.companyId, companyId), isNull(auditLogs.companyId)),
        eq(auditLogs.action, "bank.reconcile"),
        eq(auditLogs.resourceType, "bank_transaction"),
        or(ilike(auditLogs.details, `%${id}%`), ilike(auditLogs.details, `%${journalEntryId}%`))
      )
    );
  for (const audit of audits) {
    if (auditIdEquals(audit.resourceId, bank.id)) continue;
    const details = legacyAuditDetails(audit.details);
    if (!details || !auditIdEquals(details.companyId, companyId)) continue;
    const after = auditObject(details.after);
    if (
      auditIdEquals(details.paymentId, id) ||
      auditIdEquals(details.journalEntryId, journalEntryId) ||
      (after?.matchedType === "journal" && auditIdEquals(after.matchedId, journalEntryId)) ||
      (Array.isArray(after?.journalEntryIds) &&
        after.journalEntryIds.some((entry) => auditIdEquals(entry, journalEntryId)))
    )
      throw reversalReviewRequired();
  }
}

/**
 * Undo one invoice payment: reverse its own journal entry through the kernel (by entry id — the
 * payment journal's source id is the invoice, so reverseBySource would hit every payment), then
 * settle the row: delete it when the GL reversal lands on the payment's own day, otherwise (locked
 * period, explicit date) keep it and add a negative 'payment_reversal' row dated like the GL
 * reversal (T-122), and recompute the settlement status through the invoice state machine.
 * Idempotent: an already-removed or already-reversed payment is a no-op. Registered as "invoices.reversePayment".
 * `reversalDate` is the day of the GL reversal that cancelled the payment (new or already
 * existing), returned whether the row was kept or deleted (same-day); absent when there is none.
 */
export async function reverseInvoicePayment(
  input: ReverseInvoicePaymentInput
): Promise<{ reversed: boolean; invoice: Invoice | null; reversalDate?: string }> {
  return withLedgerTx(async (tx) => {
    const where = and(
      eq(invoicePayments.id, input.paymentId),
      eq(invoicePayments.companyId, input.companyId)
    );
    const [peek] = await tx
      .select({ invoiceId: invoicePayments.invoiceId })
      .from(invoicePayments)
      .where(where);
    const expected = input.expectedAllocation;
    if (expected && peek?.invoiceId !== expected.invoiceId) throw reversalReviewRequired();
    if (!peek) return { reversed: false, invoice: null };
    // Same lock order as recordInvoicePayment: invoice first, then the payment row.
    const invoice = await lockInvoice(tx, peek.invoiceId, input.companyId);
    const [payment] = await tx.select().from(invoicePayments).where(where).for("update");
    if (
      expected &&
      (payment?.invoiceId !== expected.invoiceId ||
        payment.journalEntryId !== expected.journalEntryId)
    ) {
      throw reversalReviewRequired();
    }
    if (!payment) return { reversed: false, invoice: null };
    // T-122: a negative reversal row is not a receipt, and a receipt that already has one is voided.
    if (payment.method === PAYMENT_REVERSAL_METHOD) return { reversed: false, invoice: null };
    const [alreadyVoided] = await tx
      .select({ id: invoicePayments.id })
      .from(invoicePayments)
      .where(
        and(
          eq(invoicePayments.invoiceId, payment.invoiceId),
          eq(invoicePayments.companyId, input.companyId),
          eq(invoicePayments.method, PAYMENT_REVERSAL_METHOD),
          eq(invoicePayments.reference, payment.id)
        )
      )
      .limit(1);
    if (alreadyVoided) {
      if (expected) throw reversalReviewRequired();
      return { reversed: false, invoice: null };
    }
    // A write-off is never deleted: undoing it records a dated reinstatement (history is kept).
    if (payment.method === WRITE_OFF_METHOD) {
      if (expected) throw reversalReviewRequired();
      // Manual by nature: same owner rule as the reinstate route, so no caller can bypass it.
      await assertNoActiveVatReliefClaim(tx, invoice.id, input.companyId);
      return reinstateWriteOffRow(tx, invoice, payment, input);
    }
    if (payment.method === WRITE_OFF_REINSTATEMENT_METHOD) {
      throw new DomainError(
        "REINSTATEMENT_NOT_REVERSIBLE",
        422,
        { method: payment.method },
        "A write-off reinstatement cannot be reversed; write the invoice off again."
      );
    }

    // Bank-match guard: look for any active or pending bank match that claims this payment, without
    // a tenant filter so a corrupted link cannot hide a claim. A match claims it either by
    // bank_transaction_matches.payment_id = payment.id, or by journal_entry_id =
    // payment.journal_entry_id for any target type (applyMatch records journal-target matches with
    // payment_id NULL, T-441).
    // T-713: lock the payment's journal entry before the claims query. A concurrent journal-target
    // match locks the same entry, so it either commits before this read (and is seen) or waits
    // until this reversal commits (and then fails on the reversed entry); no check-then-act gap.
    if (payment.journalEntryId) {
      await tx.execute(
        sql`SELECT id FROM journal_entries WHERE id = ${payment.journalEntryId} AND company_id = ${input.companyId} FOR UPDATE`
      );
    }
    const claims = await tx
      .select({
        match: bankTransactionMatches,
        bank: bankTransactions,
      })
      .from(bankTransactionMatches)
      .leftJoin(bankTransactions, eq(bankTransactions.id, bankTransactionMatches.bankTransactionId))
      .where(
        and(
          inArray(bankTransactionMatches.status, ["active", "pending"]),
          or(
            eq(bankTransactionMatches.paymentId, payment.id),
            // Any target type: applyMatch also records journal-target matches whose
            // journal_entry_id is this payment's entry with payment_id NULL (T-441).
            payment.journalEntryId
              ? eq(bankTransactionMatches.journalEntryId, payment.journalEntryId)
              : undefined
          )
        )
      )
      .limit(2);
    const [claim] = claims;
    let legacyBank: BankTransaction | undefined;
    if (expected) {
      if (
        claims.length !== 1 ||
        !claim.bank ||
        claim.bank.companyId !== input.companyId ||
        claim.match.companyId !== input.companyId ||
        claim.match.id !== expected.matchId ||
        claim.match.bankTransactionId !== expected.bankTransactionId ||
        claim.match.status !== "active" ||
        claim.match.targetType !== "invoice" ||
        claim.match.targetId !== payment.invoiceId ||
        claim.match.journalEntryId !== payment.journalEntryId ||
        claim.match.createdJournal
      )
        throw reversalReviewRequired();
      if (claim.match.idempotencyKey) {
        if (
          claim.match.paymentId !== payment.id ||
          !claim.match.createdBy ||
          claim.match.createdBy !== payment.createdBy ||
          payment.method !== "bank_reconciliation"
        )
          throw reversalReviewRequired();
      } else {
        if (
          !expected.legacyUnmatch ||
          !input.tx ||
          (claim.match.paymentId !== null && claim.match.paymentId !== payment.id)
        ) {
          throw reversalReviewRequired();
        }
        legacyBank = claim.bank;
      }
    } else if (claims.length !== 0) {
      throw reversalReviewRequired();
    }

    let journalToReverse: { id: string; date: Date } | undefined;
    let alreadyReversed: { originalDate: Date; reversal: { id: string; date: Date } } | undefined;
    if (payment.journalEntryId) {
      const [je] = await tx
        .select({
          date: journalEntries.date,
          reversedBy: journalEntries.reversedByEntryId,
          status: journalEntries.status,
          source: journalEntries.source,
          sourceId: journalEntries.sourceId,
        })
        .from(journalEntries)
        .where(
          and(
            eq(journalEntries.id, payment.journalEntryId),
            eq(journalEntries.companyId, input.companyId)
          )
        )
        .for("update");
      if (
        !je ||
        (expected &&
          (je.status !== "posted" ||
            je.reversedBy ||
            je.source !== "payment" ||
            je.sourceId !== invoice.id))
      ) {
        throw reversalReviewRequired();
      }
      if (je.status === "posted" && !je.reversedBy) {
        // The ledger kernel reverses the whole entry. That would also undo the
        // cash/receivable effect of every sibling payment on a shared journal.
        const [sibling] = await tx
          .select({ id: invoicePayments.id })
          .from(invoicePayments)
          .where(
            and(
              eq(invoicePayments.journalEntryId, payment.journalEntryId),
              ne(invoicePayments.id, payment.id)
            )
          )
          .limit(1);
        if (sibling) throw reversalReviewRequired();
        if (legacyBank) {
          // The older route never recorded which payment the bank line created.
          // The exact match is safe to unlink while retaining the payment and journal.
          await assertLegacyPaymentLink(tx, payment, legacyBank);
          return { reversed: false, invoice: null };
        }
        journalToReverse = { id: payment.journalEntryId, date: je.date };
      } else if (je.reversedBy) {
        // T-124: the GL already carries the reversal (bank unmatch, repair). The settlement row
        // must be dated like that entry, or as-of aging between the two dates disagrees with GL 1040.
        const [existing] = await tx
          .select({
            id: journalEntries.id,
            date: journalEntries.date,
            status: journalEntries.status,
            reversedBy: journalEntries.reversedByEntryId,
            entryKind: journalEntries.entryKind,
            reversedEntryId: journalEntries.reversedEntryId,
          })
          .from(journalEntries)
          .where(
            and(eq(journalEntries.id, je.reversedBy), eq(journalEntries.companyId, input.companyId))
          )
          .for("update");
        // The existing reversal must really reverse this payment's journal and itself stand;
        // otherwise (a corrupted link, a reversed reversal) the books need a human look.
        if (
          !existing ||
          existing.status !== "posted" ||
          existing.reversedBy ||
          existing.entryKind !== "reversal" ||
          existing.reversedEntryId !== payment.journalEntryId
        ) {
          throw reversalReviewRequired();
        }
        alreadyReversed = {
          originalDate: je.date,
          reversal: { id: existing.id, date: new Date(existing.date) },
        };
      }
    }
    // F07: an overpayment parked its excess in a customer credit (2055). Reversing the receipt
    // reverses that liability, so the credit must still be untouched and is closed with it;
    // otherwise it stays refundable with no liability behind it.
    const overpaymentCredits = (await tx
      .select()
      .from(customerCredits)
      .where(
        and(
          eq(customerCredits.companyId, input.companyId),
          eq(customerCredits.sourceType, "overpayment"),
          eq(customerCredits.sourceId, payment.id)
        )
      )
      // Same lock as lockCredit (refund/apply), taken before the period-policy lock as they do.
      .for("update")) as CustomerCredit[];
    for (const c of overpaymentCredits) {
      if (c.status !== "void" && Number(c.remaining) !== Number(c.amount)) {
        throw new DomainError(
          "CUSTOMER_CREDIT_USED",
          409,
          { creditId: c.id },
          "The customer credit from this overpayment has been applied or refunded. Reverse that first."
        );
      }
    }
    let postingDate: string | Date | null | undefined = input.date;
    if (payment.method !== WRITE_OFF_METHOD) {
      await lockPeriodPolicy(tx, input.companyId, "shared");
      await assertInvoicePaymentTaxPointOpen(tx, input.companyId, invoice.id, {
        id: payment.id,
      });
      if (has("vat.undoReliefRecoveryOnPayment")) {
        // The GL reversal already exists and cannot move, so an explicit input.date is ignored
        // here (the settlement reversal row already ignored it). The relief recovery is undone on
        // the later of that day and each recovery's own date, so both stay in one VAT period when
        // they can; where that day is filed or locked, an open day is used instead.
        const existingReversalDate = alreadyReversed
          ? uaeToday(alreadyReversed.reversal.date)
          : undefined;
        const reliefDate = alreadyReversed ? undefined : input.date;
        let paymentReversalDate = existingReversalDate || input.date || uaeToday(payment.date);
        if (!input.date && journalToReverse) {
          const originalDate = journalToReverse.date;
          const resolvedDate = await resolveUndatedReversalDate(tx, {
            companyId: input.companyId,
            date: originalDate,
          });
          paymentReversalDate = uaeToday(resolvedDate);
          if (resolvedDate.getTime() !== originalDate.getTime()) postingDate = resolvedDate;
        }
        await resolve<typeof undoReliefRecoveryOnPayment>("vat.undoReliefRecoveryOnPayment")({
          companyId: input.companyId,
          invoiceId: invoice.id,
          paymentId: payment.id,
          actorId: input.actorId,
          reason: input.reason,
          date: reliefDate,
          reversalFloorDate: existingReversalDate,
          paymentReversalDate,
          tx,
        });
      }
    }
    let reversalEntry: { id: string; date: Date } | undefined;
    if (journalToReverse) {
      const kernel = await reverseEntry(
        journalToReverse.id,
        {
          reason: input.reason,
          source: "payment_reversal",
          sourceId: payment.invoiceId,
          ...(postingDate ? { date: postingDate } : {}),
        },
        { actorId: input.actorId, tx, companyId: input.companyId }
      );
      reversalEntry = { id: kernel.reversal.id, date: new Date(kernel.reversal.date) };
    }
    if (overpaymentCredits.length) {
      await tx
        .update(customerCredits)
        .set({ status: "void", remaining: 0, updatedAt: new Date() })
        .where(
          inArray(
            customerCredits.id,
            overpaymentCredits.map((c) => c.id)
          )
        );
    }
    // Compare with the day the GL carried the payment (its journal), not the row's own date:
    // legacy or imported rows can differ.
    const settlementReversal = reversalEntry ?? alreadyReversed?.reversal;
    const originalJournalDate = journalToReverse?.date ?? alreadyReversed?.originalDate;
    if (
      settlementReversal &&
      originalJournalDate &&
      uaeToday(settlementReversal.date) !== uaeToday(originalJournalDate)
    ) {
      // T-122: the GL reversal landed on another day than the payment (its period is locked, or
      // the caller chose a date). Keep the payment and add a negative row dated like the GL
      // reversal, so as-of settlement and aging tie to GL 1040 on every date; the settlement rule
      // sums invoice_payments up to the as-of date. Same day: nothing to tell apart, so delete.
      await tx.insert(invoicePayments).values({
        invoiceId: payment.invoiceId,
        companyId: input.companyId,
        amount: -Number(payment.amount),
        date: settlementReversal.date,
        method: PAYMENT_REVERSAL_METHOD,
        reference: payment.id,
        notes: input.reason,
        paymentAccountId: null,
        exchangeRate: null,
        journalEntryId: settlementReversal.id,
        createdBy: input.actorId,
      });
    } else {
      await tx.delete(invoicePayments).where(eq(invoicePayments.id, payment.id));
    }
    const updated = await refreshSettlementStatus(tx, invoice.id);
    return {
      reversed: true,
      invoice: (updated as Invoice) ?? null,
      ...(settlementReversal ? { reversalDate: uaeToday(settlementReversal.date) } : {}),
    };
  }, input.tx);
}

export type ReverseInvoicePaymentService = typeof reverseInvoicePayment;

/** Register "invoices.recordPayment" and "invoices.reversePayment" (idempotent). */
export function registerInvoicePaymentService(): void {
  if (!has("invoices.recordPayment")) provide("invoices.recordPayment", recordInvoicePayment);
  if (!has("invoices.reversePayment")) provide("invoices.reversePayment", reverseInvoicePayment);
}

// ─── Customer credits ───────────────────────────────────────────────────────

export async function listCustomerCredits(companyId: string, status?: string) {
  const conds = [eq(customerCredits.companyId, companyId)];
  if (status) conds.push(eq(customerCredits.status, status));
  return db
    .select()
    .from(customerCredits)
    .where(and(...conds))
    .orderBy(desc(customerCredits.createdAt));
}

async function lockCredit(
  tx: LedgerTx,
  creditId: string,
  companyId: string
): Promise<CustomerCredit> {
  await tx.execute(
    sql`SELECT id FROM customer_credits WHERE id = ${creditId} AND company_id = ${companyId} FOR UPDATE`
  );
  const [credit] = await tx
    .select()
    .from(customerCredits)
    .where(and(eq(customerCredits.id, creditId), eq(customerCredits.companyId, companyId)));
  if (!credit) throw new DomainError("CUSTOMER_CREDIT_NOT_FOUND", 404);
  if (credit.status !== "open") {
    throw new DomainError("CUSTOMER_CREDIT_CLOSED", 409, { status: credit.status });
  }
  return credit;
}

function fxLine(
  diffBase: number,
  fxAcc: { gain: string; loss: string },
  kind: "creditApplied" | "refundDeposit" | "refundCredit",
  params: Record<string, string>
): PostJournalLineInput[] {
  if (diffBase > 0)
    return [
      { accountId: fxAcc.gain, creditFils: diffBase, ...journalLine(`${kind}FxGain`, params) },
    ];
  if (diffBase < 0)
    return [
      { accountId: fxAcc.loss, debitFils: -diffBase, ...journalLine(`${kind}FxLoss`, params) },
    ];
  return [];
}

async function reduceCredit(tx: LedgerTx, credit: CustomerCredit, amountFils: number) {
  const remainingFils = toFils(credit.remaining, { rounding: "halfUp" }) - amountFils;
  await tx
    .update(customerCredits)
    .set({
      remaining: Number(fromFils(remainingFils)),
      status: remainingFils === 0 ? "closed" : "open",
      updatedAt: new Date(),
    })
    .where(eq(customerCredits.id, credit.id));
}

/**
 * Apply a customer credit to an open invoice of the same customer currency:
 *   Dr customer-credit liability  (amount × credit rate)
 *   Cr Accounts Receivable        (amount × invoice rate)
 *   ± realised FX for any rate difference.
 */
export async function applyCustomerCredit(args: {
  companyId: string;
  creditId: string;
  invoiceId: string;
  amountFils: number;
  date: string;
  userId: string;
}) {
  const out = await withLedgerTx(async (tx) => {
    // Lock invoice first (consistent with reversal order: invoice → credit),
    // then credit.  Reversing the lock order creates a deadlock window when a
    // concurrent reversal path locks the invoice before this path locks the credit.
    const invoice = await lockInvoice(tx, args.invoiceId, args.companyId);
    const credit = await lockCredit(tx, args.creditId, args.companyId);
    if (
      invoice.invoiceType === "credit_note" ||
      !["sent", "posted", "partial"].includes(invoice.status)
    ) {
      throw new DomainError(
        "INVOICE_NOT_OPEN",
        409,
        { status: invoice.status },
        "Credits can only be applied to an issued, unpaid invoice."
      );
    }
    const baseCurrency = await loadBaseCurrency(args.companyId, tx);
    if (documentCurrency(invoice.currency, baseCurrency) !== credit.currency.toUpperCase()) {
      throw new DomainError("CURRENCY_MISMATCH", 422, {
        credit: credit.currency,
        invoice: invoice.currency,
      });
    }
    // T-328: a credit settles only the same customer's invoice (checked before any write).
    let creditParty: PartyRef = { id: credit.contactId, name: credit.customerName };
    // T-341: any party-less credit that points at an invoice (credit note, overpayment) uses
    // that invoice's customer.
    if (!hasParty(creditParty) && credit.invoiceId) {
      const [original] = await tx
        .select({ contactId: invoices.contactId, customerName: invoices.customerName })
        .from(invoices)
        .where(and(eq(invoices.id, credit.invoiceId), eq(invoices.companyId, args.companyId)));
      if (original) creditParty = { id: original.contactId, name: original.customerName };
    }
    if (!partiesMatch(creditParty, { id: invoice.contactId, name: invoice.customerName })) {
      throw new DomainError(
        "CREDIT_PARTY_MISMATCH",
        409,
        undefined,
        "This credit belongs to a different customer than the invoice."
      );
    }
    const remaining = toFils(credit.remaining, { rounding: "halfUp" });
    if (args.amountFils > remaining) {
      throw new DomainError("CREDIT_EXCEEDS_REMAINING", 409, { remaining: fromFils(remaining) });
    }
    const open = await invoiceOpenFils(tx, invoice);
    if (args.amountFils > open) {
      throw new DomainError("CREDIT_EXCEEDS_INVOICE_BALANCE", 409, { open: fromFils(open) });
    }
    const creditRate =
      credit.currency.toUpperCase() === baseCurrency ? "1" : String(credit.exchangeRate);
    const invRate = invoiceRate(invoice, baseCurrency);
    const liabBase = toBase(args.amountFils, creditRate);
    let arBase = toBase(args.amountFils, invRate);
    const ar = await getArAccount(tx, args.companyId);
    const foreign = credit.currency.toUpperCase() !== baseCurrency;
    // T-494: cap the A/R credit at the ledger residual (and clear it exactly on the final
    // application), like a payment (T-483); the difference lands on realised FX.
    if (foreign) {
      const { residualAed, priorSettlements } = await loadInvoiceArResidual(tx, {
        companyId: args.companyId,
        invoiceId: invoice.id,
        receivableAccountId: ar,
      });
      arBase = capApplyArBaseFils({
        arBaseFils: arBase,
        residualFils: residualAed == null ? null : Math.round(residualAed * 100),
        settlesInFull: args.amountFils === open,
        priorSettlements,
      });
    }
    const fxAcc = liabBase !== arBase ? await getFxAccounts(tx, args.companyId) : null;
    const labelParams = { invoice: invoice.number };
    // A4 (M1): a customer deposit carried VAT on receipt; applying it to the invoice (which
    // charges VAT in full) reverses that share from 2020 so the supply's VAT is declared once.
    const isDeposit = credit.sourceType === "deposit";
    const deposit = isDeposit
      ? await depositConsumptionLines(
          tx,
          credit,
          args.amountFils,
          { kind: "depositApplied", params: labelParams },
          args.date
        )
      : null;
    const lines: PostJournalLineInput[] = [
      ...(deposit
        ? deposit.lines
        : [
            {
              accountId: credit.liabilityAccountId,
              debitFils: liabBase,
              ...journalLine("creditApplied", labelParams),
              ...(foreign
                ? {
                    foreignCurrency: credit.currency,
                    foreignDebit: fromFils(args.amountFils),
                    exchangeRate: creditRate,
                  }
                : {}),
            },
          ]),
      {
        accountId: ar,
        creditFils: arBase,
        controlLeg: "receivables",
        ...journalLine("creditApplied", labelParams),
        ...(foreign
          ? {
              foreignCurrency: credit.currency,
              foreignCredit: fromFils(args.amountFils),
              exchangeRate: invRate,
            }
          : {}),
      },
      // Extinguishing a larger liability than the receivable cleared is a gain.
      ...(fxAcc ? fxLine(liabBase - arBase, fxAcc, "creditApplied", labelParams) : []),
    ];
    const [alloc] = await tx
      .insert(customerCreditAllocations)
      .values({
        companyId: args.companyId,
        creditId: credit.id,
        kind: "apply",
        invoiceId: invoice.id,
        amount: Number(fromFils(args.amountFils)),
        date: new Date(`${args.date}T00:00:00.000Z`),
        exchangeRate: Number(invRate),
        vatAmount: deposit ? Number(fromFils(deposit.vatFils)) : null,
        createdBy: args.userId,
      })
      .returning();
    const { entry } = await postJournal(
      {
        companyId: args.companyId,
        date: args.date,
        ...(isDeposit
          ? journalMemo("depositApplied", {
              ref: deposit!.deposit.number,
              invoice: invoice.number,
            })
          : journalMemo("creditApplied", { invoice: invoice.number })),
        status: "posted",
        source: isDeposit ? CUSTOMER_DEPOSIT_SOURCE : "customer_credit",
        sourceId: alloc.id,
        idempotencyKey: `customer_credit:${alloc.id}:apply`,
        // T-494: a capped A/R leg may be foreign-only (zero base) when the base residual is spent.
        allowForeignOnlyLines: foreign,
        lines,
      },
      { actorId: args.userId, tx }
    );
    await tx
      .update(customerCreditAllocations)
      .set({ journalEntryId: entry.id })
      .where(eq(customerCreditAllocations.id, alloc.id));
    await reduceCredit(tx, credit, args.amountFils);
    if (isDeposit) await syncDepositStatus(tx, credit);
    const updated = await refreshSettlementStatus(tx, invoice.id);
    return { allocationId: alloc.id, journalEntryId: entry.id, invoice: updated as Invoice };
  });
  if (out.invoice?.status === "paid") {
    emitDomainEvent("invoice.paid", {
      companyId: args.companyId,
      entityId: args.invoiceId,
      actorUserId: args.userId,
    });
  }
  return out;
}

/**
 * Refund (part of) a customer credit through a cash/bank account:
 *   Dr customer-credit liability  (amount × credit rate)
 *   Cr cash / bank                (amount × refund rate)
 *   ± realised FX.
 */
export async function refundCustomerCredit(args: {
  companyId: string;
  creditId: string;
  amountFils: number;
  date: string;
  paymentAccountId: string;
  exchangeRate?: number | null;
  reference?: string | null;
  userId: string;
}) {
  await assertCashOrBankAccount(args.companyId, args.paymentAccountId);
  return withLedgerTx(async (tx) => {
    const credit = await lockCredit(tx, args.creditId, args.companyId);
    const remaining = toFils(credit.remaining, { rounding: "halfUp" });
    if (args.amountFils > remaining) {
      throw new DomainError("CREDIT_EXCEEDS_REMAINING", 409, { remaining: fromFils(remaining) });
    }
    const base = await loadBaseCurrency(args.companyId, tx);
    const foreign = isForeignCurrency(credit.currency, base);
    const creditRate = foreign ? String(credit.exchangeRate) : "1";
    let refundRate = creditRate;
    if (foreign && args.exchangeRate && args.exchangeRate > 0) {
      refundRate = String(args.exchangeRate);
    } else if (foreign) {
      try {
        const spot = await getRate(args.companyId, credit.currency, base, args.date, {
          tx,
          pegDefault: false,
        });
        if (!spot.stale) refundRate = spot.rateText;
      } catch (error) {
        if (!(error instanceof DomainError && error.code === "NO_EXCHANGE_RATE")) throw error;
      }
    }
    const liabBase = toBase(args.amountFils, creditRate);
    // A2 (C4): the bank line is measured in the bank account's own currency.
    const leg = await cashLegFor({
      companyId: args.companyId,
      base,
      bankCurrency: await bankCurrencyOf(
        args.companyId,
        args.paymentAccountId,
        ledgerQueryable(tx)
      ),
      docCurrency: foreign ? credit.currency : base,
      docAmountFils: args.amountFils,
      docRate: refundRate,
      date: args.date,
      tx,
    });
    const cashBase = leg.cashBaseFils;
    const fxAcc = liabBase !== cashBase ? await getFxAccounts(tx, args.companyId) : null;
    const isDeposit = credit.sourceType === "deposit";
    const labelKind = isDeposit ? "refundDeposit" : "refundCredit";
    const labelParams = { party: credit.customerName };
    // A4 (M1): refunding an advance reverses its share of the VAT declared on receipt.
    const deposit = isDeposit
      ? await depositConsumptionLines(
          tx,
          credit,
          args.amountFils,
          { kind: "refundDeposit", params: labelParams },
          args.date
        )
      : null;
    const lines: PostJournalLineInput[] = [
      ...(deposit
        ? deposit.lines
        : [
            {
              accountId: credit.liabilityAccountId,
              debitFils: liabBase,
              ...journalLine(labelKind, labelParams),
              ...(foreign
                ? {
                    foreignCurrency: credit.currency,
                    foreignDebit: fromFils(args.amountFils),
                    exchangeRate: creditRate,
                  }
                : {}),
            },
          ]),
      {
        accountId: args.paymentAccountId,
        creditFils: cashBase,
        ...journalLine(labelKind, labelParams),
        ...(leg.tag
          ? {
              foreignCurrency: leg.tag.foreignCurrency,
              foreignCredit: leg.tag.amount,
              exchangeRate: leg.tag.exchangeRate,
            }
          : {}),
      },
      // Paying out more base than the liability carried is a loss, less a gain.
      ...(fxAcc ? fxLine(liabBase - cashBase, fxAcc, labelKind, labelParams) : []),
    ];
    const [alloc] = await tx
      .insert(customerCreditAllocations)
      .values({
        companyId: args.companyId,
        creditId: credit.id,
        kind: "refund",
        paymentAccountId: args.paymentAccountId,
        amount: Number(fromFils(args.amountFils)),
        date: new Date(`${args.date}T00:00:00.000Z`),
        exchangeRate: Number(refundRate),
        reference: args.reference ?? null,
        vatAmount: deposit ? Number(fromFils(deposit.vatFils)) : null,
        createdBy: args.userId,
      })
      .returning();
    const { entry } = await postJournal(
      {
        companyId: args.companyId,
        date: args.date,
        ...journalMemo(isDeposit ? "refundDeposit" : "refundCredit", {
          party: credit.customerName,
        }),
        status: "posted",
        source: isDeposit ? CUSTOMER_DEPOSIT_SOURCE : "customer_credit",
        sourceId: alloc.id,
        idempotencyKey: `customer_credit:${alloc.id}:refund`,
        lines,
      },
      { actorId: args.userId, tx }
    );
    await tx
      .update(customerCreditAllocations)
      .set({ journalEntryId: entry.id })
      .where(eq(customerCreditAllocations.id, alloc.id));
    await reduceCredit(tx, credit, args.amountFils);
    if (isDeposit) await syncDepositStatus(tx, credit);
    return { allocationId: alloc.id, journalEntryId: entry.id };
  });
}

// ─── Bad-debt write-off and the allowance for doubtful debts (A3: H1, M5) ───────
//
// A write-off is a settlement of the invoice (IFRS 9.5.4.4: no reasonable expectation of
// recovery), so it is an invoice_payments row with method 'write_off' and no payment account:
// the one settlement rule (server/reporting/settlement.ts) closes the document and the aging
// keeps tying to GL 1040. The journal debits the bad-debt expense (5120) or, against an
// allowance already provided, the allowance for doubtful debts (1045), and credits A/R at the
// invoice's booking rate. VAT bad-debt relief (FDL 8/2017 Art. 64) is a separate step on the
// written-off amount (server/tax/vat-adjustments.service.ts). A later receipt reinstates the
// write-off first (bad debt recovered), then settles as a normal payment.

export const WRITE_OFF_METHOD = "write_off";
/**
 * Undoing a write-off never edits or deletes the write-off row: it adds a NEGATIVE settlement row
 * of this method dated on the reinstatement date (its `reference` is the write-off row's id and
 * its journal is the reversal of the write-off journal, dated the same). The settlement rule sums
 * invoice_payments up to `asOf`, so every earlier date keeps its original A/R and aging, and the
 * invoice is open again from the reinstatement date on.
 */
export const WRITE_OFF_REINSTATEMENT_METHOD = "write_off_reinstatement";
export const WRITE_OFF_SOURCE = "invoice_write_off";
export const ALLOWANCE_SOURCE = "doubtful_debt_allowance";
export const BAD_DEBT_EXPENSE_CODE = "5120";
const ALLOWANCE_CODE = ALLOWANCE_FOR_DOUBTFUL_DEBTS_CODE;

/** Allowance balance (fils, credit) at `asOf` read inside the caller's transaction. */
async function allowanceFilsInTx(tx: LedgerTx, companyId: string, asOf: string): Promise<number> {
  const res = await tx.execute(
    sql`SELECT COALESCE(SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100)), 0)::text AS f
          FROM journal_lines jl
          JOIN journal_entries je ON je.id = jl.entry_id
          JOIN accounts a ON a.id = jl.account_id
         WHERE je.company_id = ${companyId} AND je.status = 'posted' AND a.company_id = ${companyId}
           AND a.code = ${ALLOWANCE_CODE}
           AND ((je.date + interval '4 hours')::date) <= ${asOf}::date`
  );
  const rows = ((res as { rows?: unknown[] }).rows ?? res) as Array<{ f: string }>;
  return Number(rows[0]?.f ?? 0);
}

/**
 * What can be debited from the allowance on `asOf` without any later day's running balance going
 * negative: min(balance as of `asOf`, lowest running balance on any day >= `asOf`), floored at 0.
 * A back-dated draw therefore cannot overdraw 1045 from a later write-off's date (T-412).
 */
async function allowanceDrawableFilsInTx(
  tx: LedgerTx,
  companyId: string,
  asOf: string
): Promise<number> {
  const res = await tx.execute(
    sql`WITH d AS (
          SELECT ((je.date + interval '4 hours')::date) AS day,
                 SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100)) AS delta
            FROM journal_lines jl
            JOIN journal_entries je ON je.id = jl.entry_id
            JOIN accounts a ON a.id = jl.account_id
           WHERE je.company_id = ${companyId} AND je.status = 'posted' AND a.company_id = ${companyId}
             AND a.code = ${ALLOWANCE_CODE}
           GROUP BY 1
        ), r AS (
          SELECT day, SUM(delta) OVER (ORDER BY day) AS bal FROM d
        )
        SELECT LEAST(
                 COALESCE((SELECT bal FROM r WHERE day <= ${asOf}::date ORDER BY day DESC LIMIT 1), 0),
                 COALESCE((SELECT MIN(bal) FROM r WHERE day >= ${asOf}::date), 1000000000000)
               )::text AS f`
  );
  const rows = ((res as { rows?: unknown[] }).rows ?? res) as Array<{ f: string }>;
  return Math.max(0, Number(rows[0]?.f ?? 0));
}

async function ensureReceivableAccount(companyId: string, code: "5120" | "1045") {
  const found = await storage.getAccountByCode(companyId, code);
  if (found && found.isActive && !found.isArchived) return found;
  const template =
    code === "5120"
      ? {
          nameEn: "Bad Debt Expense",
          nameAr: "مصروف الديون المعدومة",
          description: "Receivables written off and impairment losses on trade receivables",
          type: "expense",
          subType: "operating_expense",
        }
      : {
          nameEn: "Allowance for Doubtful Debts",
          nameAr: "مخصص الديون المشكوك في تحصيلها",
          description: "Loss allowance on trade receivables (IFRS 9 simplified approach)",
          type: "asset",
          subType: "contra_asset",
        };
  return storage.createAccount({
    companyId,
    code,
    ...template,
    isVatAccount: false,
    vatType: null,
    isSystemAccount: false,
  } as Parameters<typeof storage.createAccount>[0]);
}

/** Written-off amount (document-currency fils) still standing on an invoice (net of reinstatements). */
export async function invoiceWrittenOffFils(
  tx: LedgerTx,
  companyId: string,
  invoiceId: string
): Promise<number> {
  const res = await tx.execute(
    sql`SELECT COALESCE(SUM(ROUND(amount * 100)), 0)::text AS f FROM invoice_payments
         WHERE company_id = ${companyId} AND invoice_id = ${invoiceId}
           AND method IN (${WRITE_OFF_METHOD}, ${WRITE_OFF_REINSTATEMENT_METHOD})`
  );
  const rows = ((res as { rows?: unknown[] }).rows ?? res) as Array<{ f: string }>;
  return Number(rows[0]?.f ?? 0);
}

export interface WriteOffInput {
  companyId: string;
  invoiceId: string;
  date: string;
  /** Document-currency fils; default the whole open balance. */
  amountFils?: number | null;
  against?: "expense" | "allowance";
  reason: string;
  userId: string;
}

export async function writeOffInvoice(input: WriteOffInput) {
  const expense = await ensureReceivableAccount(input.companyId, BAD_DEBT_EXPENSE_CODE);
  const allowanceAcct =
    input.against === "allowance"
      ? await ensureReceivableAccount(input.companyId, ALLOWANCE_CODE)
      : null;
  return withLedgerTx(async (tx) => {
    const invoice = await lockInvoice(tx, input.invoiceId, input.companyId);
    if (invoice.invoiceType === "credit_note") {
      throw new DomainError("CANNOT_WRITE_OFF_CREDIT_NOTE", 422);
    }
    if (!["sent", "posted", "partial"].includes(invoice.status)) {
      throw new DomainError(
        "INVOICE_NOT_OPEN",
        409,
        { status: invoice.status },
        "Only an issued invoice with an open balance can be written off."
      );
    }
    const open = await invoiceOpenFils(tx, invoice);
    const amount = input.amountFils ?? open;
    if (amount <= 0 || amount > open) {
      throw new DomainError(
        "WRITE_OFF_EXCEEDS_BALANCE",
        422,
        { open: fromFils(open), attempted: fromFils(amount) },
        "The write-off cannot exceed the invoice's open balance."
      );
    }
    const baseCurrency = await loadBaseCurrency(input.companyId, tx);
    const rate = invoiceRate(invoice, baseCurrency);
    let base = toBase(amount, rate);
    const foreign = isForeignCurrency(invoice.currency, baseCurrency);
    const ar = await getArAccount(tx, input.companyId);
    // T-500: a write-off settles the invoice like a payment, so its A/R leg is capped at the ledger
    // residual (and clears it exactly on a full write-off); the expense debit follows the same
    // base amount. When the base residual is already spent the entry is foreign-only.
    if (foreign) {
      const { residualAed, priorSettlements } = await loadInvoiceArResidual(tx, {
        companyId: input.companyId,
        invoiceId: invoice.id,
        receivableAccountId: ar,
      });
      base = capApplyArBaseFils({
        arBaseFils: base,
        residualFils: residualAed == null ? null : Math.round(residualAed * 100),
        settlesInFull: amount === open,
        priorSettlements,
      });
    }
    const foreignCode = foreign ? documentCurrency(invoice.currency, baseCurrency) : null;
    // Against the allowance: use what is provided, the rest is a direct expense. Lock the allowance
    // account (same row lock as setDoubtfulDebtAllowance; order: invoice, allowance, journal) so
    // two concurrent write-offs cannot both read and draw the same balance (T-412).
    if (allowanceAcct) {
      await tx.execute(
        sql`SELECT id FROM accounts WHERE id = ${allowanceAcct.id} AND company_id = ${input.companyId} FOR NO KEY UPDATE`
      );
    }
    const fromAllowance = allowanceAcct
      ? Math.min(base, await allowanceDrawableFilsInTx(tx, input.companyId, input.date))
      : 0;
    const writeOffParams = { invoice: invoice.number };
    const [row] = await tx
      .insert(invoicePayments)
      .values({
        invoiceId: invoice.id,
        companyId: input.companyId,
        amount: Number(fromFils(amount)),
        date: new Date(`${input.date}T00:00:00.000Z`),
        method: WRITE_OFF_METHOD,
        reference: "Write-off",
        notes: input.reason,
        paymentAccountId: null,
        exchangeRate: null,
        createdBy: input.userId,
      })
      .returning();
    const lines: PostJournalLineInput[] = [];
    if (fromAllowance > 0) {
      lines.push({
        accountId: allowanceAcct!.id,
        debitFils: fromAllowance,
        ...journalLine("badDebtWriteOffAllowanceUsed", writeOffParams),
      });
    }
    if (base === 0 && foreignCode) {
      // Foreign-only (also against the allowance: its foreign debit sits on 5120, base 0): the document amount is written off with no base left to move.
      lines.push({
        accountId: expense.id,
        ...journalLine("badDebtWriteOff", writeOffParams),
        foreignCurrency: foreignCode,
        foreignDebit: fromFils(amount),
        exchangeRate: rate,
      });
    } else if (base - fromAllowance > 0) {
      lines.push({
        accountId: expense.id,
        debitFils: base - fromAllowance,
        ...journalLine("badDebtWriteOff", writeOffParams),
      });
    }
    lines.push({
      accountId: ar,
      creditFils: base,
      controlLeg: "receivables",
      ...journalLine("badDebtWriteOff", writeOffParams),
      ...(foreign
        ? {
            foreignCurrency: documentCurrency(invoice.currency, baseCurrency),
            foreignCredit: fromFils(amount),
            exchangeRate: rate,
          }
        : {}),
    });
    const { entry } = await postJournal(
      {
        companyId: input.companyId,
        date: input.date,
        ...journalMemo("badDebtWriteOff", { invoice: invoice.number, reason: input.reason }),
        status: "posted",
        source: WRITE_OFF_SOURCE,
        sourceId: invoice.id,
        idempotencyKey: `${WRITE_OFF_SOURCE}:${row.id}`,
        allowForeignOnlyLines: foreign,
        lines,
      },
      { actorId: input.userId, tx }
    );
    await tx
      .update(invoicePayments)
      .set({ journalEntryId: entry.id })
      .where(eq(invoicePayments.id, row.id));
    const updated = await refreshSettlementStatus(tx, invoice.id);
    return {
      writeOff: { ...row, journalEntryId: entry.id },
      journalEntryId: entry.id,
      amount: Number(fromFils(amount)),
      baseAmount: Number(fromFils(base)),
      fromAllowance: Number(fromFils(fromAllowance)),
      toExpense: Number(fromFils(base - fromAllowance)),
      invoice: updated as Invoice,
    };
  });
}

/**
 * Owner rule: a manual write-off reinstatement is refused while an active VAT bad-debt relief
 * claim (FDL 8/2017 Art. 64) exists for the invoice. Call under the invoice lock.
 */
async function assertNoActiveVatReliefClaim(
  tx: LedgerTx,
  invoiceId: string,
  companyId: string
): Promise<void> {
  const [claim] = await tx
    .select({ id: badDebtReliefClaims.id })
    .from(badDebtReliefClaims)
    .where(
      and(
        eq(badDebtReliefClaims.invoiceId, invoiceId),
        eq(badDebtReliefClaims.companyId, companyId),
        eq(badDebtReliefClaims.status, "claimed")
      )
    )
    .limit(1);
  if (claim) {
    throw new DomainError(
      "REINSTATE_BLOCKED_VAT_RELIEF_CLAIMED",
      409,
      { claimId: claim.id },
      "This invoice has an active VAT bad-debt relief claim. Reverse the VAT bad-debt relief claim first, then reinstate the write-off."
    );
  }
}

/**
 * Reinstate one write-off row inside `tx` (lock order: invoice, then the row). Adds a negative
 * settlement row dated `input.date` and reverses the write-off journal on that date through the
 * kernel; the write-off row and its journal stay as they were, so reports as of any earlier date
 * do not change. Idempotent: a row that already has a reinstatement is a no-op.
 */
async function reinstateWriteOffRow(
  tx: LedgerTx,
  invoice: Invoice,
  writeOff: typeof invoicePayments.$inferSelect,
  input: { companyId: string; actorId: string; reason: string; date?: string | null }
): Promise<{ reversed: boolean; invoice: Invoice | null }> {
  const [done] = await tx
    .select({ id: invoicePayments.id })
    .from(invoicePayments)
    .where(
      and(
        eq(invoicePayments.invoiceId, invoice.id),
        eq(invoicePayments.companyId, input.companyId),
        eq(invoicePayments.method, WRITE_OFF_REINSTATEMENT_METHOD),
        eq(invoicePayments.reference, writeOff.id)
      )
    )
    .limit(1);
  if (done) return { reversed: false, invoice: null };
  const writeOffDay = uaeToday(writeOff.date);
  const date = input.date || writeOffDay;
  if (date < writeOffDay) {
    throw new DomainError(
      "REINSTATE_BEFORE_WRITE_OFF",
      422,
      { writeOffDate: writeOffDay, date },
      "A write-off cannot be reinstated before the date it was written off."
    );
  }
  let journalEntryId: string | null = null;
  if (writeOff.journalEntryId) {
    // The reversal re-credits 1045 when the write-off drew on it: take the allowance lock first
    // (order invoice, allowance, journal) so it cannot deadlock with a write-off (T-412).
    const drewRes = await tx.execute(
      sql`SELECT a.id FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
           WHERE jl.entry_id = ${writeOff.journalEntryId} AND a.company_id = ${input.companyId}
             AND a.code = ${ALLOWANCE_CODE} LIMIT 1`
    );
    const [drew] = ((drewRes as { rows?: unknown[] }).rows ?? drewRes) as Array<{ id: string }>;
    if (drew) {
      await tx.execute(
        sql`SELECT id FROM accounts WHERE id = ${drew.id} AND company_id = ${input.companyId} FOR NO KEY UPDATE`
      );
    }
    const { reversal } = await reverseEntry(
      writeOff.journalEntryId,
      {
        reason: input.reason,
        source: "payment_reversal",
        sourceId: invoice.id,
        date,
      },
      { actorId: input.actorId, tx, companyId: input.companyId }
    );
    journalEntryId = reversal.id;
  }
  await tx.insert(invoicePayments).values({
    invoiceId: invoice.id,
    companyId: input.companyId,
    amount: -Number(writeOff.amount),
    date: new Date(`${date}T00:00:00.000Z`),
    method: WRITE_OFF_REINSTATEMENT_METHOD,
    reference: writeOff.id,
    notes: input.reason,
    paymentAccountId: null,
    exchangeRate: null,
    journalEntryId,
    createdBy: input.actorId,
  });
  const updated = await refreshSettlementStatus(tx, invoice.id);
  return { reversed: true, invoice: (updated as Invoice) ?? null };
}

/**
 * Reinstate the written-off balance of an invoice (newest write-off first) until at least
 * `neededFils` is open again, or all of it when `neededFils` is null: the bad debt is recovered
 * or the write-off was wrong. Each write-off journal is reversed on `date` and a negative
 * settlement row is added on `date`; nothing dated earlier changes. A receipt dated before the
 * write-off (`neededFils` set) reinstates on the write-off date instead.
 */
export async function reinstateWriteOffs(input: {
  companyId: string;
  invoiceId: string;
  date: string;
  reason: string;
  userId: string;
  neededFils?: number | null;
  /**
   * Manual reinstatement only: refuse while an active VAT bad-debt relief claim (FDL 8/2017
   * Art. 64) exists for the invoice. Checked under the invoice lock, which claim creation and
   * reversal also take, so a concurrent claim cannot slip through. The receipt-triggered caller
   * leaves this unset (the payment hook reverses the relief itself).
   */
  blockIfVatReliefClaimed?: boolean;
  tx?: LedgerTx;
}): Promise<{ reinstatedFils: number; invoice: Invoice | null }> {
  return withLedgerTx(async (tx) => {
    const invoice = await lockInvoice(tx, input.invoiceId, input.companyId);
    if (input.blockIfVatReliefClaimed)
      await assertNoActiveVatReliefClaim(tx, invoice.id, input.companyId);
    const rows = await tx
      .select()
      .from(invoicePayments)
      .where(
        and(
          eq(invoicePayments.invoiceId, invoice.id),
          eq(invoicePayments.companyId, input.companyId),
          eq(invoicePayments.method, WRITE_OFF_METHOD)
        )
      )
      .orderBy(desc(invoicePayments.date), desc(invoicePayments.createdAt));
    // Take the allowance lock once, before any reversal holds the entry-number lock, when any
    // write-off drew on 1045 (order invoice, allowance, journal; T-412).
    const entryIds = rows.map((r) => r.journalEntryId).filter((id): id is string => !!id);
    if (entryIds.length) {
      const drewRes = await tx.execute(
        sql`SELECT DISTINCT a.id FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
             WHERE jl.entry_id IN (${sql.join(
               entryIds.map((id) => sql`${id}`),
               sql`, `
             )}) AND a.company_id = ${input.companyId} AND a.code = ${ALLOWANCE_CODE}`
      );
      const drew = ((drewRes as { rows?: unknown[] }).rows ?? drewRes) as Array<{ id: string }>;
      for (const d of drew) {
        await tx.execute(
          sql`SELECT id FROM accounts WHERE id = ${d.id} AND company_id = ${input.companyId} FOR NO KEY UPDATE`
        );
      }
    }
    let open = await invoiceOpenFils(tx, invoice);
    let reinstated = 0;
    let latest: Invoice | null = invoice;
    for (const r of rows) {
      if (input.neededFils != null && open >= input.neededFils) break;
      const f = toFils(r.amount, { rounding: "halfUp" });
      const writeOffDay = uaeToday(r.date);
      const out = await reinstateWriteOffRow(tx, invoice, r, {
        companyId: input.companyId,
        actorId: input.userId,
        reason: input.reason,
        date: input.neededFils != null && input.date < writeOffDay ? writeOffDay : input.date,
      });
      if (out.reversed) {
        reinstated += f;
        open += f;
        latest = out.invoice;
      }
    }
    return { reinstatedFils: reinstated, invoice: latest };
  }, input.tx);
}

/** Allowance for doubtful debts at `asOf` (base currency) and the account carrying it. */
export async function getDoubtfulDebtAllowance(companyId: string, asOf: string | null) {
  const acct = await storage.getAccountByCode(companyId, ALLOWANCE_CODE);
  const fils = await allowanceForDoubtfulDebtsFils(companyId, asOf);
  return {
    accountId: acct?.id ?? null,
    accountCode: ALLOWANCE_CODE,
    asOf,
    balance: Number(fromFils(fils)),
  };
}

/**
 * Set the allowance for doubtful debts to `targetFils` at `date` (IFRS 9.5.5.15 simplified
 * approach: a lifetime expected-credit-loss estimate the accountant enters). An increase posts
 * Dr 5120 impairment loss / Cr 1045; a decrease reverses it. Receivables (1040) and the aging
 * are untouched; the aging shows the allowance as a reconciling line to net receivables.
 */
export async function setDoubtfulDebtAllowance(input: {
  companyId: string;
  date: string;
  targetFils: number;
  memo?: string | null;
  userId: string;
}) {
  const expense = await ensureReceivableAccount(input.companyId, BAD_DEBT_EXPENSE_CODE);
  const allowance = await ensureReceivableAccount(input.companyId, ALLOWANCE_CODE);
  return withLedgerTx(async (tx) => {
    await tx.execute(
      sql`SELECT id FROM accounts WHERE id = ${allowance.id} AND company_id = ${input.companyId} FOR NO KEY UPDATE`
    );
    const current = await allowanceFilsInTx(tx, input.companyId, input.date);
    const delta = input.targetFils - current;
    // A back-dated release cannot take 1045 below zero on any later day: refuse rather than
    // partially apply (the response and audit log must state what was actually posted).
    if (delta < 0) {
      const drawable = await allowanceDrawableFilsInTx(tx, input.companyId, input.date);
      if (-delta > drawable) {
        throw new DomainError(
          "ALLOWANCE_RELEASE_EXCEEDS_AVAILABLE",
          409,
          { availableFils: drawable, available: fromFils(drawable), requested: fromFils(-delta) },
          "The release is larger than the allowance still available on that date."
        );
      }
    }
    if (delta === 0) {
      throw new DomainError(
        "ALLOWANCE_NO_CHANGE",
        422,
        { balance: fromFils(current) },
        "The allowance already has this balance."
      );
    }
    const allowanceLine = journalLine(delta > 0 ? "allowanceIncreaseLine" : "allowanceReleaseLine");
    const memoFields = journalMemo(
      delta > 0
        ? input.memo
          ? "allowanceIncreaseNote"
          : "allowanceIncrease"
        : input.memo
          ? "allowanceReleaseNote"
          : "allowanceRelease",
      { note: input.memo ?? "" }
    );
    const { entry } = await postJournal(
      {
        companyId: input.companyId,
        date: input.date,
        ...memoFields,
        status: "posted",
        source: ALLOWANCE_SOURCE,
        sourceId: allowance.id,
        lines:
          delta > 0
            ? [
                { accountId: expense.id, debitFils: delta, ...allowanceLine },
                { accountId: allowance.id, creditFils: delta, ...allowanceLine },
              ]
            : [
                { accountId: allowance.id, debitFils: -delta, ...allowanceLine },
                { accountId: expense.id, creditFils: -delta, ...allowanceLine },
              ],
      },
      { actorId: input.userId, tx }
    );
    return {
      journalEntryId: entry.id,
      previousBalance: Number(fromFils(current)),
      balance: Number(fromFils(input.targetFils)),
      change: Number(fromFils(delta)),
    };
  });
}
