// DatabaseStorage part: Invoices, invoice lines, quotes, credit notes, recurring invoices and invoice payments.
// Domain classes are chained with `extends` and composed into DatabaseStorage in
// server/storage.ts (R20-09); import `storage` from "./storage", not these classes.

import { randomBytes } from "node:crypto";
import { journalMemo } from "@shared/journal-memo";
import { uaeToday } from "@shared/uae-date";
import {
  accounts,
  creditNoteLines,
  creditNotes,
  customerCredits,
  invoiceLines,
  invoicePayments,
  invoices,
  journalEntries,
  paymentChases,
  quoteLines,
  quotes,
  recurringInvoices,
  type CreditNote,
  type CreditNoteLine,
  type InsertCreditNote,
  type InsertCreditNoteLine,
  type InsertInvoice,
  type InsertInvoiceLine,
  type InsertQuote,
  type InsertQuoteLine,
  type InsertRecurringInvoice,
  type Invoice,
  type InvoiceLine,
  type InvoicePayment,
  type JournalEntry,
  type Quote,
  type QuoteLine,
  type RecurringInvoice,
} from "@shared/schema";
import { db, rowsFromResult, type AppDatabase } from "../db";
import { loadInvoiceArResidual, maxResidualShortfallFils } from "../services/invoice-ar-residual";
import { and, desc, eq, getTableColumns, inArray, isNull, lte, or, sql } from "drizzle-orm";
import { DomainError } from "../errors";
import Decimal from "decimal.js";
import {
  isTerminal,
  statusFromPayments,
  type InvoiceStatus,
} from "../services/invoice-state-machine";
import { ACCOUNT_CODES } from "../constants";
import { allocatePayment, buildPaymentJournalLines } from "../services/invoice-lifecycle";
import { getCustomerCreditAccount, invoiceVatEventTime } from "../services/invoice-posting.service";
import { deleteDraft, isForeignCurrency, loadBaseCurrency, postJournal } from "../ledger";
import type { InvoiceSummary, ReconcileScanInvoice } from "./types";
import { DEFAULT_LIST_LIMIT } from "./helpers";
import {
  findKeyedPayment,
  idempotencyNotes,
  recordPaymentIdempotencyClaim,
} from "../services/invoice-payment-idempotency";
import {
  claimRequestKey,
  RequestKeyReplay,
  storeRequestKey,
  type RequestKeyScope,
} from "../services/request-keys";
import { assertInvoicePaymentTaxPointOpen } from "../ledger/vat-lock";
import { lockPeriodPolicy } from "../services/period-lock.service";
import { LedgerStorage } from "./ledger";
import { receivableSettlementPartsSql } from "../reporting/settlement";

export class SalesStorage extends LedgerStorage {
  // Invoices
  async getInvoice(id: string, companyId: string): Promise<Invoice | undefined> {
    const [invoice] = await db
      .select()
      .from(invoices)
      .where(and(eq(invoices.id, id), eq(invoices.companyId, companyId)));
    return invoice || undefined;
  }

  /** Unscoped lookup — caller MUST authorise via hasCompanyAccess on the
   * returned record's companyId before using it. */
  async getInvoiceById(id: string): Promise<Invoice | undefined> {
    const [invoice] = await db.select().from(invoices).where(eq(invoices.id, id));
    return invoice || undefined;
  }

  async getInvoicesByCompanyId(companyId: string): Promise<Invoice[]> {
    return await db
      .select()
      .from(invoices)
      .where(eq(invoices.companyId, companyId))
      .orderBy(desc(invoices.date));
  }

  /** Narrow invoice projection for AI reconcile (sent/paid only, newest first; no SQL row cap). */
  async getInvoicesForReconcileScan(companyId: string): Promise<ReconcileScanInvoice[]> {
    return await db
      .select({
        id: invoices.id,
        customerName: invoices.customerName,
        total: invoices.total,
        date: invoices.date,
        number: invoices.number,
      })
      .from(invoices)
      .where(and(eq(invoices.companyId, companyId), inArray(invoices.status, ["sent", "paid"])))
      .orderBy(desc(invoices.date));
  }

  // Trimmed projection used by list endpoints — strips einvoiceXml (full UBL
  // doc) and einvoiceHash, which can each be 10-50KB per invoice and bloat
  // the JSON payload by 100x for a tenant with hundreds of submitted invoices.
  async getInvoicesSummaryByCompanyId(
    companyId: string,
    opts: { limit?: number; offset?: number } = {}
  ): Promise<InvoiceSummary[]> {
    const limit = opts.limit ?? DEFAULT_LIST_LIMIT;
    const offset = opts.offset ?? 0;
    return await db
      .select({
        id: invoices.id,
        companyId: invoices.companyId,
        number: invoices.number,
        customerName: invoices.customerName,
        customerTrn: invoices.customerTrn,
        date: invoices.date,
        dueDate: invoices.dueDate,
        paymentTerms: invoices.paymentTerms,
        currency: invoices.currency,
        exchangeRate: invoices.exchangeRate,
        baseCurrencyAmount: invoices.baseCurrencyAmount,
        subtotal: invoices.subtotal,
        vatAmount: invoices.vatAmount,
        total: invoices.total,
        status: invoices.status,
        shareToken: invoices.shareToken,
        shareTokenExpiresAt: invoices.shareTokenExpiresAt,
        einvoiceUuid: invoices.einvoiceUuid,
        einvoiceStatus: invoices.einvoiceStatus,
        reminderCount: invoices.reminderCount,
        lastReminderSentAt: invoices.lastReminderSentAt,
        invoiceType: invoices.invoiceType,
        originalInvoiceId: invoices.originalInvoiceId,
        legacyCreditNoteId: invoices.legacyCreditNoteId,
        isRecurring: invoices.isRecurring,
        recurringInterval: invoices.recurringInterval,
        nextRecurringDate: invoices.nextRecurringDate,
        recurringEndDate: invoices.recurringEndDate,
        contactId: invoices.contactId,
        createdAt: invoices.createdAt,
      })
      .from(invoices)
      .where(eq(invoices.companyId, companyId))
      .orderBy(desc(invoices.date), desc(invoices.createdAt), desc(invoices.id))
      .limit(limit)
      .offset(offset);
  }

  /**
   * R20-05: keyset (cursor) page of a company's invoices, newest first, by
   * (created_at, id) — backed by idx_invoices_company_created_id. The cursor
   * is opaque to clients: base64url("<created_at ISO>|<id>").
   */
  async getInvoicesPage(
    companyId: string,
    opts: {
      limit: number;
      cursor?: string | null;
      status?: string;
      type?: string;
      source?: string;
    }
  ): Promise<{
    items: Omit<Invoice, "einvoiceXml" | "einvoiceHash">[];
    nextCursor: string | null;
  }> {
    const conds = [eq(invoices.companyId, companyId)];
    // Derived filters used by dashboard drill-through links (R13-21):
    //   open    = issued, not fully settled (sent | posted | partial)
    //   overdue = open with a due date before today (UAE calendar day)
    const OPEN_STATUSES = ["sent", "posted", "partial"];
    if (opts.status === "open" || opts.status === "overdue") {
      conds.push(inArray(invoices.status, OPEN_STATUSES));
      if (!opts.type) conds.push(eq(invoices.invoiceType, "invoice"));
      if (opts.status === "overdue") {
        conds.push(
          sql`${invoices.dueDate} IS NOT NULL AND ${invoices.dueDate}::date < (now() AT TIME ZONE 'Asia/Dubai')::date`
        );
      }
    } else if (opts.status) {
      conds.push(eq(invoices.status, opts.status));
    }
    if (opts.type) conds.push(eq(invoices.invoiceType, opts.type));
    // WQ1 (13.5): "Source: API" filter.
    if (opts.source) conds.push(eq(invoices.source, opts.source));
    if (opts.cursor) {
      let createdAt: Date | null = null;
      let cursorTs = "";
      let id = "";
      try {
        const raw = Buffer.from(opts.cursor, "base64url").toString("utf8");
        const [ts, rid] = raw.split("|");
        createdAt = /^\d{4}-\d{2}-\d{2}[ T][\d:.]+$/.test(ts ?? "") ? new Date(`${ts}Z`) : null;
        cursorTs = ts ?? "";
        id = rid ?? "";
      } catch {
        createdAt = null;
      }
      if (!createdAt || Number.isNaN(createdAt.getTime()) || !/^[0-9a-f-]{36}$/i.test(id)) {
        throw new DomainError("INVALID_CURSOR", 400);
      }
      conds.push(
        sql`(${invoices.createdAt}, ${invoices.id}) < (${cursorTs}::timestamp, ${id}::uuid)`
      );
    }
    const { einvoiceXml: _x, einvoiceHash: _h, ...cols } = getTableColumns(invoices);
    const rows = await db
      .select({ ...cols, cursorTs: sql<string>`${invoices.createdAt}::text` })
      .from(invoices)
      .where(and(...conds))
      .orderBy(desc(invoices.createdAt), desc(invoices.id))
      .limit(opts.limit + 1);
    const page = rows.slice(0, opts.limit);
    const last = page[page.length - 1];
    const nextCursor =
      rows.length > opts.limit && last
        ? Buffer.from(`${last.cursorTs}|${last.id}`, "utf8").toString("base64url")
        : null;
    const items = page.map(
      ({ cursorTs: _c, ...rest }: { cursorTs: string } & Record<string, unknown>) => rest
    ) as Omit<Invoice, "einvoiceXml" | "einvoiceHash">[];
    return { items, nextCursor };
  }

  async createInvoice(
    insertInvoice: InsertInvoice,
    exec: Pick<AppDatabase, "insert"> = db
  ): Promise<Invoice> {
    const [invoice] = await exec.insert(invoices).values(insertInvoice).returning();
    return invoice;
  }

  async updateInvoice(
    id: string,
    companyId: string,
    data: Partial<InsertInvoice>
  ): Promise<Invoice> {
    const [invoice] = await db
      .update(invoices)
      .set(data)
      .where(and(eq(invoices.id, id), eq(invoices.companyId, companyId)))
      .returning();
    if (!invoice) {
      throw new Error("Invoice not found");
    }
    return invoice;
  }

  async updateInvoiceStatus(id: string, companyId: string, status: string): Promise<Invoice> {
    const [invoice] = await db
      .update(invoices)
      .set({ status })
      .where(and(eq(invoices.id, id), eq(invoices.companyId, companyId)))
      .returning();

    if (!invoice) {
      throw new Error("Invoice not found");
    }

    return invoice;
  }

  async deleteInvoice(id: string, companyId: string): Promise<void> {
    await db.delete(invoices).where(and(eq(invoices.id, id), eq(invoices.companyId, companyId)));
  }

  async getInvoiceByShareToken(token: string): Promise<Invoice | undefined> {
    const [invoice] = await db.select().from(invoices).where(eq(invoices.shareToken, token));
    return invoice || undefined;
  }

  async ensureInvoiceShareToken(
    invoice: Pick<Invoice, "id" | "companyId" | "shareToken" | "shareTokenExpiresAt">
  ): Promise<string> {
    const now = new Date();
    if (
      invoice.shareToken &&
      (!invoice.shareTokenExpiresAt || new Date(invoice.shareTokenExpiresAt) > now)
    ) {
      return invoice.shareToken;
    }

    const scope = and(eq(invoices.id, invoice.id), eq(invoices.companyId, invoice.companyId));
    const token = randomBytes(16).toString("hex");
    const expiresAt = new Date(now.getTime() + 90 * 86_400_000);
    // Update only an expired or empty link. Concurrent callers use the winning token.
    const [updated] = await db
      .update(invoices)
      .set({ shareToken: token, shareTokenExpiresAt: expiresAt })
      .where(and(scope, or(isNull(invoices.shareToken), lte(invoices.shareTokenExpiresAt, now))))
      .returning({ token: invoices.shareToken });
    if (updated?.token) return updated.token;
    const [stored] = await db.select({ token: invoices.shareToken }).from(invoices).where(scope);
    if (!stored?.token) throw new DomainError("INVOICE_NOT_FOUND", 404);
    return stored.token;
  }

  // Invoice Lines
  async createInvoiceLine(insertLine: InsertInvoiceLine): Promise<InvoiceLine> {
    const [line] = await db.insert(invoiceLines).values(insertLine).returning();
    return line;
  }

  async getInvoiceLinesByInvoiceId(invoiceId: string): Promise<InvoiceLine[]> {
    return await db.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, invoiceId));
  }

  async getInvoiceLinesByInvoiceIds(invoiceIds: string[]): Promise<InvoiceLine[]> {
    if (invoiceIds.length === 0) return [];
    return await db.select().from(invoiceLines).where(inArray(invoiceLines.invoiceId, invoiceIds));
  }

  async deleteInvoiceLinesByInvoiceId(invoiceId: string): Promise<void> {
    await db.delete(invoiceLines).where(eq(invoiceLines.invoiceId, invoiceId));
  }

  // Quotes
  async getQuotesByCompanyId(companyId: string): Promise<Quote[]> {
    return await db
      .select()
      .from(quotes)
      .where(eq(quotes.companyId, companyId))
      .orderBy(desc(quotes.createdAt));
  }

  async getQuote(id: string): Promise<Quote | undefined> {
    const [quote] = await db.select().from(quotes).where(eq(quotes.id, id)).limit(1);
    return quote;
  }

  async createQuote(data: InsertQuote): Promise<Quote> {
    const [quote] = await db.insert(quotes).values(data).returning();
    return quote;
  }

  async updateQuote(id: string, data: Partial<InsertQuote>): Promise<Quote | undefined> {
    const [quote] = await db
      .update(quotes)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(quotes.id, id))
      .returning();
    return quote;
  }

  async deleteQuote(id: string): Promise<void> {
    await db.delete(quotes).where(eq(quotes.id, id));
  }

  async getQuoteLinesByQuoteId(quoteId: string): Promise<QuoteLine[]> {
    return await db.select().from(quoteLines).where(eq(quoteLines.quoteId, quoteId));
  }

  async createQuoteLine(data: InsertQuoteLine): Promise<QuoteLine> {
    const [line] = await db.insert(quoteLines).values(data).returning();
    return line;
  }

  async deleteQuoteLinesByQuoteId(quoteId: string): Promise<void> {
    await db.delete(quoteLines).where(eq(quoteLines.quoteId, quoteId));
  }

  // Credit notes
  async getCreditNotesByCompanyId(companyId: string): Promise<CreditNote[]> {
    return await db
      .select()
      .from(creditNotes)
      .where(eq(creditNotes.companyId, companyId))
      .orderBy(desc(creditNotes.createdAt));
  }

  async getCreditNote(id: string): Promise<CreditNote | undefined> {
    const [note] = await db.select().from(creditNotes).where(eq(creditNotes.id, id)).limit(1);
    return note;
  }

  async createCreditNote(data: InsertCreditNote): Promise<CreditNote> {
    const [note] = await db.insert(creditNotes).values(data).returning();
    return note;
  }

  async updateCreditNote(
    id: string,
    data: Partial<InsertCreditNote>
  ): Promise<CreditNote | undefined> {
    const [note] = await db
      .update(creditNotes)
      .set({ ...data, updatedAt: new Date() })
      .where(eq(creditNotes.id, id))
      .returning();
    return note;
  }

  async deleteCreditNote(id: string): Promise<void> {
    await db.delete(creditNotes).where(eq(creditNotes.id, id));
  }

  async getCreditNoteLinesByCreditNoteId(creditNoteId: string): Promise<CreditNoteLine[]> {
    return await db
      .select()
      .from(creditNoteLines)
      .where(eq(creditNoteLines.creditNoteId, creditNoteId));
  }

  async createCreditNoteLine(data: InsertCreditNoteLine): Promise<CreditNoteLine> {
    const [line] = await db.insert(creditNoteLines).values(data).returning();
    return line;
  }

  async deleteCreditNoteLinesByCreditNoteId(creditNoteId: string): Promise<void> {
    await db.delete(creditNoteLines).where(eq(creditNoteLines.creditNoteId, creditNoteId));
  }

  // Recurring Invoices
  async getRecurringInvoicesByCompanyId(companyId: string): Promise<RecurringInvoice[]> {
    return await db
      .select()
      .from(recurringInvoices)
      .where(eq(recurringInvoices.companyId, companyId))
      .orderBy(desc(recurringInvoices.createdAt));
  }

  async getRecurringInvoice(id: string): Promise<RecurringInvoice | undefined> {
    const [item] = await db.select().from(recurringInvoices).where(eq(recurringInvoices.id, id));
    return item || undefined;
  }

  async getDueRecurringInvoices(): Promise<RecurringInvoice[]> {
    return await db
      .select()
      .from(recurringInvoices)
      .where(
        and(
          eq(recurringInvoices.isActive, true),
          // Due on or before today's Dubai day (next_run_date is a timestamp holding a date).
          sql`${recurringInvoices.nextRunDate}::date <= ${uaeToday()}::date`
        )
      );
  }

  async fetchAndLockNextDueRecurringInvoice(
    tx: typeof db,
    excludeIds: string[] = []
  ): Promise<RecurringInvoice | undefined> {
    // Pessimistic row lock with SKIP LOCKED — concurrent cron runners see
    // the row as "unavailable" rather than the same row twice. Eliminates
    // the throwaway-invoice + safeDeleteInvoice pattern that left holes in
    // the FTA-required sequential allocator.
    //
    // `excludeIds` skips templates the caller has already visited in this
    // cron tick. Without this, a period-locked or errored template stays
    // "earliest due" and the scheduler would re-fetch it on every loop
    // iteration, starving later due templates.
    // W3-A: the excluded ids are bound one parameter each (a JS array bound
    // to `::uuid[]` failed, and the scheduler then spun on the same error),
    // and the locked row is re-read through Drizzle so the template comes
    // back camelCased (raw SELECT * rows are snake_case: linesJson was
    // undefined and every template was disabled as "invalid").
    const exclude =
      excludeIds.length === 0
        ? sql``
        : sql`AND id NOT IN (${sql.join(
            excludeIds.map((id) => sql`${id}::uuid`),
            sql`, `
          )})`;
    const result = await tx.execute(sql`
      SELECT id FROM recurring_invoices
      WHERE is_active = true
        AND next_run_date::date <= ${uaeToday()}::date
        ${exclude}
      ORDER BY next_run_date ASC
      LIMIT 1
      FOR UPDATE SKIP LOCKED
    `);
    const rows = rowsFromResult<{ id: string }>(result);
    if (!rows[0]) return undefined;
    const [template] = await tx
      .select()
      .from(recurringInvoices)
      .where(eq(recurringInvoices.id, rows[0].id));
    return template;
  }

  async createRecurringInvoice(data: InsertRecurringInvoice): Promise<RecurringInvoice> {
    const [item] = await db.insert(recurringInvoices).values(data).returning();
    return item;
  }

  async updateRecurringInvoice(
    id: string,
    data: Partial<RecurringInvoice>
  ): Promise<RecurringInvoice> {
    const [item] = await db
      .update(recurringInvoices)
      .set(data)
      .where(eq(recurringInvoices.id, id))
      .returning();
    if (!item) {
      throw new Error("Recurring invoice not found");
    }
    return item;
  }

  async deleteRecurringInvoice(id: string): Promise<void> {
    await db.delete(recurringInvoices).where(eq(recurringInvoices.id, id));
  }

  // Invoice Payments
  async getInvoicePaymentsByInvoiceId(invoiceId: string): Promise<InvoicePayment[]> {
    return await db
      .select()
      .from(invoicePayments)
      .where(eq(invoicePayments.invoiceId, invoiceId))
      .orderBy(desc(invoicePayments.createdAt));
  }

  async getInvoicePaymentsByCompanyId(companyId: string): Promise<InvoicePayment[]> {
    return await db
      .select()
      .from(invoicePayments)
      .where(eq(invoicePayments.companyId, companyId))
      .orderBy(desc(invoicePayments.createdAt));
  }

  async getJournalEntriesBySource(
    companyId: string,
    source: string,
    sourceId: string
  ): Promise<JournalEntry[]> {
    return await db
      .select()
      .from(journalEntries)
      .where(
        and(
          eq(journalEntries.companyId, companyId),
          eq(journalEntries.source, source),
          eq(journalEntries.sourceId, sourceId)
        )
      );
  }

  async recordInvoicePayment(input: {
    invoiceId: string;
    companyId: string;
    amount: number;
    date: Date;
    method: string;
    reference: string | null;
    notes: string | null;
    paymentAccountId: string;
    paymentAccountCurrency?: string | null;
    /**
     * A2 (C4): currency the bank account holds and its rate to base. Omitted: the cash leg is
     * tagged with the invoice currency (legacy). currency null: a base-currency account (no tag).
     */
    cashLeg?: { currency: string | null; rate: string | null };
    /** A-B5: AED-per-unit rate on the payment date; enables realised FX and
     *  cross-currency settlement. Null = settle at the invoice rate (no FX). */
    paymentExchangeRate?: number | null;
    receivableAccountId: string;
    createdBy: string;
    /** Guard against silent overpayment. An amount exceeding the outstanding
     *  balance is only booked as a customer advance when the caller explicitly
     *  opts in. Without this flag, an over-balance payment is rejected so a
     *  fat-fingered figure cannot post a phantom liability. */
    allowCredit?: boolean;
    /** T-646: dedupe key (kept in notes); a repeat under the invoice lock replays the receipt. */
    idempotencyKey?: string | null;
    /** T-757: payment-account repair re-records under the key it moved: skip the replay lookup. */
    idempotencyReclass?: boolean;
    /** T-757: reason appended to the journal memo (the receipt notes hold the key). */
    journalNote?: string | null;
    /** T-1099: repeat-save key, claimed first in the posting transaction and stored with it. */
    requestKey?: RequestKeyScope | null;
    /** WQ1: run inside the caller's transaction (receive payment, cash sale) as a savepoint. */
    tx?: typeof db;
  }): Promise<{
    payment: InvoicePayment;
    invoice: Invoice;
    journalEntryId: string;
    totalPaid: number;
    /** T-646: true when a keyed repeat returned the stored receipt (nothing was written). */
    idempotentReplay?: true;
  }> {
    return await (input.tx ?? db).transaction(async (tx: typeof db) => {
      // T-1099: the key's advisory lock is the first lock; a repeat answers with the stored result.
      if (input.requestKey) {
        const hit = await claimRequestKey(tx, input.requestKey);
        if (hit) throw new RequestKeyReplay(hit);
      }
      // Lock the invoice row. Concurrent payment writers will queue here.
      const lockResult = await tx.execute(sql`
        SELECT id, company_id, currency, total, status, number, exchange_rate
        FROM invoices
        WHERE id = ${input.invoiceId}
        FOR UPDATE
      `);
      const lockedRows = rowsFromResult<{
        id: string;
        company_id: string;
        currency: string;
        total: number;
        status: string;
        number?: string;
        exchange_rate?: number | string | null;
      }>(lockResult);
      const lockedInvoice = lockedRows[0];
      if (!lockedInvoice) {
        const e: Error & { code?: string; details?: unknown } = new Error("Invoice not found");
        e.code = "INVOICE_NOT_FOUND";
        throw e;
      }
      if (lockedInvoice.company_id !== input.companyId) {
        const e: Error & { code?: string; details?: unknown } = new Error(
          "Invoice does not belong to company"
        );
        e.code = "INVOICE_COMPANY_MISMATCH";
        throw e;
      }
      if (input.idempotencyKey && input.notes) {
        throw new DomainError(
          "INVALID_PAYMENT_NOTES",
          422,
          undefined,
          "Payment notes cannot be combined with an Idempotency-Key."
        );
      }
      // T-646: under the invoice lock, a repeat of a keyed request replays the stored receipt.
      if (input.idempotencyKey && !input.idempotencyReclass) {
        const replay = await findKeyedPayment(tx, {
          companyId: input.companyId,
          invoiceId: input.invoiceId,
          idempotencyKey: input.idempotencyKey,
          amount: input.amount,
          paymentAccountId: input.paymentAccountId,
        });
        if (replay) return { ...replay, idempotentReplay: true as const };
      }
      if (isTerminal(lockedInvoice.status)) {
        const e: Error & { code?: string; details?: unknown } = new Error(
          `Cannot record payment on ${lockedInvoice.status} invoice`
        );
        e.code = "INVOICE_TERMINAL";
        throw e;
      }
      // A-B5: a currency mismatch is allowed when an explicit payment-date rate
      // is supplied (cross-currency settlement, e.g. paying a USD invoice from
      // an AED bank account) — the rate converts the cash and realised FX is
      // posted. Without a rate we keep the strict guard.
      const hasPaymentRate = !!(input.paymentExchangeRate && input.paymentExchangeRate > 0);
      if (
        input.paymentAccountCurrency &&
        input.paymentAccountCurrency !== lockedInvoice.currency &&
        !hasPaymentRate
      ) {
        const e: Error & { code?: string; details?: unknown } = new Error(
          `Payment account currency (${input.paymentAccountCurrency}) does not match invoice currency (${lockedInvoice.currency})`
        );
        e.code = "CURRENCY_MISMATCH";
        throw e;
      }

      // Sum existing settlements INSIDE the lock so we see the canonical figure:
      // the one settlement rule (server/reporting/settlement.ts, D5c) — payments,
      // issued credit notes and applied customer credits.
      const parts = receivableSettlementPartsSql("si");
      const sumResult = await tx.execute(sql`
        SELECT ${sql.raw(parts.paid)} AS paid,
               ${sql.raw(parts.credited)} AS credited,
               ${sql.raw(parts.applied)} AS applied
          FROM (SELECT ${input.invoiceId}::uuid AS id, ${lockedInvoice.company_id}::uuid AS company_id) si
      `);
      const sumRows = rowsFromResult<{
        paid: number | string;
        credited: number | string;
        applied: number | string;
      }>(sumResult);

      // Decimal.js comparison so summing many payments cannot drift past
      // the invoice total via binary-float error and silently overpay.
      const totalD = new Decimal(lockedInvoice.total);
      const previouslyPaidD = new Decimal(sumRows[0]?.paid ?? 0);
      const creditedD = new Decimal(sumRows[0]?.credited ?? 0).plus(sumRows[0]?.applied ?? 0);
      const amountD = new Decimal(input.amount);
      const remainingD = totalD.minus(previouslyPaidD).minus(creditedD);

      // A-B12: split the payment between receivables and any customer credit (2055).
      const allocation = allocatePayment({
        amount: amountD.toNumber(),
        remaining: remainingD.toNumber(),
        tolerance: 0.005,
      });
      // Guard: refuse to turn an over-balance payment into a customer advance
      // unless the caller explicitly opted in. This stops a mistyped amount
      // (e.g. 100000 instead of 1000.00) from silently posting a large,
      // unrecoverable liability with a success response.
      if (allocation.customerCredit > 0 && !input.allowCredit) {
        const e: Error & { code?: string; details?: unknown } = new Error(
          `Payment ${amountD.toFixed(2)} exceeds the outstanding balance ${remainingD.toFixed(2)}. ` +
            `Re-send with allowCredit=true to record the excess as a customer advance.`
        );
        e.code = "PAYMENT_EXCEEDS_BALANCE";
        e.details = { balance: remainingD.toNumber(), attempted: amountD.toNumber() };
        throw e;
      }
      let customerCreditAccountId: string | null = null;
      if (allocation.customerCredit > 0) {
        // L5: an overpayment is money owed back to the customer, not deferred revenue: it goes
        // to 2055 Customer Credit Balances (the account credit notes use), created on demand.
        // 2050 stays the contract liability for deposits / advances (IFRS 15.106).
        customerCreditAccountId = await getCustomerCreditAccount(tx, input.companyId);
      }

      // A-B5/A-B12: compute the balanced legs via the tested pure builder. AR
      // clears at the invoice rate; cash at the payment-date rate (when one is
      // supplied — else the invoice rate, i.e. no FX, identical to before).
      const invRate =
        Number(lockedInvoice.exchange_rate) > 0 ? Number(lockedInvoice.exchange_rate) : 1;
      const payRate = hasPaymentRate ? Number(input.paymentExchangeRate) : invRate;
      // Resolve FX gain/loss accounts only when realised FX is possible: a differing payment
      // rate, or an overpayment (T-479). With a customer credit the bank, A/R and 2055 legs are
      // each rounded half-up on their own, so at the SAME rate they can differ by 1 fil and the
      // residual lands on FX gain/loss. Without a credit, bank and A/R are the one rounded figure.
      // (The settles-in-full override below also loads them, but only when the ledger A/R residual
      // is positive; this makes the lookup independent of that.)
      let fxGainAccountId: string | null = null;
      let fxLossAccountId: string | null = null;
      if ((hasPaymentRate && Math.abs(payRate - invRate) > 1e-9) || allocation.customerCredit > 0) {
        const fxRows = await tx
          .select()
          .from(accounts)
          .where(
            and(
              eq(accounts.companyId, input.companyId),
              inArray(accounts.code, [ACCOUNT_CODES.FX_GAIN, ACCOUNT_CODES.FX_LOSS])
            )
          );
        fxGainAccountId = fxRows.find((a) => a.code === ACCOUNT_CODES.FX_GAIN)?.id ?? null;
        fxLossAccountId = fxRows.find((a) => a.code === ACCOUNT_CODES.FX_LOSS)?.id ?? null;
      }
      // W3-A (R03-22): a payment that settles the invoice in full clears the
      // exact A/R residual on the ledger (foreign invoices: rounding on earlier
      // credit notes / part payments would otherwise leave a fils behind).
      let receivableCreditAedOverride: number | null = null;
      // T-483: the A/R credit never exceeds what the ledger still holds for this invoice.
      let receivableResidualCapAed: number | null = null;
      let receivableResidualMaxShortfallAed: number | null = null;
      const settlesInFull = remainingD.minus(allocation.appliedToReceivable).abs().lte(0.005);
      // W5-C (R14-19): foreign means "not the company's functional currency".
      const companyBase = await loadBaseCurrency(input.companyId, tx);
      const isForeignInvoice = isForeignCurrency(lockedInvoice.currency, companyBase);
      if (isForeignInvoice) {
        const { residualAed, priorSettlements } = await loadInvoiceArResidual(tx, {
          companyId: input.companyId,
          invoiceId: input.invoiceId,
          receivableAccountId: input.receivableAccountId,
        });
        const r = residualAed ?? Number.NaN;
        receivableResidualMaxShortfallAed = maxResidualShortfallFils(priorSettlements) / 100;
        if (Number.isFinite(r)) {
          if (settlesInFull && r > 0) receivableCreditAedOverride = r;
          // T-483: rounded-up part payments can leave a residual below the next converted
          // credit (or 0): cap the A/R leg there; the difference goes to realised FX.
          receivableResidualCapAed = Math.max(r, 0);
        }
      }
      if (isForeignInvoice && !fxGainAccountId && !fxLossAccountId) {
        const fxRows = await tx
          .select()
          .from(accounts)
          .where(
            and(
              eq(accounts.companyId, input.companyId),
              inArray(accounts.code, [ACCOUNT_CODES.FX_GAIN, ACCOUNT_CODES.FX_LOSS])
            )
          );
        fxGainAccountId = fxRows.find((a) => a.code === ACCOUNT_CODES.FX_GAIN)?.id ?? null;
        fxLossAccountId = fxRows.find((a) => a.code === ACCOUNT_CODES.FX_LOSS)?.id ?? null;
      }
      const built = buildPaymentJournalLines({
        receivableCreditAedOverride,
        receivableResidualCapAed,
        receivableResidualMaxShortfallAed,
        appliedToReceivable: allocation.appliedToReceivable,
        customerCredit: allocation.customerCredit,
        invoiceRate: invRate,
        paymentRate: payRate,
        paymentAccountId: input.paymentAccountId,
        receivableAccountId: input.receivableAccountId,
        customerCreditAccountId,
        fxGainAccountId,
        fxLossAccountId,
        ref: lockedInvoice.number || input.invoiceId,
      });
      if (!built.ok) {
        const e: Error & { code?: string; details?: unknown } = new Error(built.message);
        e.code = built.code;
        throw e;
      }

      // W3-A: posted through the ledger kernel inside this transaction (exact
      // fils balance, account/period guards, in-transaction numbering). The
      // payment date is the journal date (R03-13).
      const foreignCur = isForeignInvoice ? lockedInvoice.currency.toUpperCase() : null;
      // A2 (C4, IAS 21): the cash leg is measured in the bank account's own currency.
      const cashTag = (debitAed: number) => {
        const leg = input.cashLeg;
        if (!leg) {
          return foreignCur
            ? {
                foreignCurrency: foreignCur,
                foreignDebit: amountD.toFixed(2),
                exchangeRate: String(payRate),
              }
            : {};
        }
        if (!leg.currency) return {};
        if (leg.currency === foreignCur) {
          return {
            foreignCurrency: foreignCur,
            foreignDebit: amountD.toFixed(2),
            exchangeRate: String(payRate),
          };
        }
        const rate = new Decimal(leg.rate ?? 1);
        return {
          foreignCurrency: leg.currency,
          foreignDebit: new Decimal(debitAed).div(rate).toFixed(2),
          exchangeRate: rate.toString(),
        };
      };
      // Filing can post a journal for this date while holding the VAT-return lock.
      await lockPeriodPolicy(tx, input.companyId, "shared");
      await assertInvoicePaymentTaxPointOpen(tx, input.companyId, input.invoiceId, {
        date: input.date,
        appliedAmount: allocation.appliedToReceivable,
      });
      const { entry } = await postJournal(
        {
          companyId: input.companyId,
          date: uaeToday(input.date),
          ...(input.journalNote
            ? journalMemo("paymentReceivedNote", {
                ref: lockedInvoice.number || input.invoiceId,
                method: input.method,
                note: input.journalNote,
              })
            : journalMemo("paymentReceived", {
                ref: lockedInvoice.number || input.invoiceId,
                method: input.method,
              })),
          status: "posted",
          source: "payment",
          sourceId: input.invoiceId,
          allowFutureDate: true,
          // T-483: the A/R leg may be foreign-only (zero base) when the base residual is spent.
          allowForeignOnlyLines: !!foreignCur,
          lines: built.lines.map((l) => {
            const isAr = l.accountId === input.receivableAccountId && l.debit === 0;
            // W5-C (R14-16): the cash leg carries the foreign amount received so a
            // foreign-currency bank account reports its balance in its own currency.
            const isCash = l.accountId === input.paymentAccountId && l.debit > 0;
            return {
              accountId: l.accountId,
              debit: l.debit > 0 ? l.debit.toFixed(2) : undefined,
              credit: l.credit > 0 ? l.credit.toFixed(2) : undefined,
              description: l.description,
              lineKey: l.lineKey,
              lineParams: l.lineParams,
              ...(foreignCur && isAr
                ? {
                    foreignCurrency: foreignCur,
                    foreignCredit: new Decimal(allocation.appliedToReceivable).toFixed(2),
                    exchangeRate: String(invRate),
                  }
                : {}),
              ...(foreignCur && l.accountId === customerCreditAccountId && l.credit > 0
                ? {
                    foreignCurrency: foreignCur,
                    foreignCredit: new Decimal(allocation.customerCredit).toFixed(2),
                    exchangeRate: String(payRate),
                  }
                : {}),
              ...(isCash ? cashTag(l.debit) : {}),
              ...(isAr ? { controlLeg: "receivables" as const } : {}),
            };
          }),
        },
        { actorId: input.createdBy, tx }
      );

      // Record the payment row.
      const [payment] = await tx
        .insert(invoicePayments)
        .values({
          invoiceId: input.invoiceId,
          companyId: input.companyId,
          amount: input.amount,
          date: input.date,
          method: input.method,
          reference: input.reference,
          notes: input.idempotencyKey ? idempotencyNotes(input.idempotencyKey) : input.notes,
          paymentAccountId: input.paymentAccountId,
          exchangeRate: hasPaymentRate ? payRate : null,
          journalEntryId: entry.id,
          createdBy: input.createdBy,
          createdAt: invoiceVatEventTime(input.companyId, input.invoiceId),
        })
        .returning();
      if (input.requestKey) {
        await storeRequestKey(tx, input.requestKey, {
          invoiceId: input.invoiceId,
          paymentId: payment.id,
        });
      }
      // T-722: the key outlives the receipt row (same-day void deletes it).
      if (input.idempotencyKey) {
        await recordPaymentIdempotencyClaim(
          tx as unknown as Parameters<typeof recordPaymentIdempotencyClaim>[0],
          input.companyId,
          input.invoiceId,
          input.idempotencyKey
        );
      }

      // W3-A: an overpayment is a customer credit that can be applied to a
      // later invoice or refunded (customer_credits, liability 2055).
      if (allocation.customerCredit > 0 && customerCreditAccountId) {
        const [inv] = await tx.select().from(invoices).where(eq(invoices.id, input.invoiceId));
        await tx.insert(customerCredits).values({
          companyId: input.companyId,
          contactId: inv?.contactId ?? null,
          customerName: inv?.customerName ?? "",
          sourceType: "overpayment",
          sourceId: payment.id,
          invoiceId: input.invoiceId,
          currency: lockedInvoice.currency || "AED",
          exchangeRate: payRate,
          liabilityAccountId: customerCreditAccountId,
          amount: allocation.customerCredit,
          remaining: allocation.customerCredit,
          status: "open",
          createdBy: input.createdBy,
        });
      }

      // Recompute status from the canonical settled total (post-insert).
      const newTotalPaid = previouslyPaidD.plus(amountD).toNumber();
      const newStatus = statusFromPayments(
        lockedInvoice.status as InvoiceStatus,
        Number(lockedInvoice.total),
        new Decimal(newTotalPaid).plus(creditedD).toNumber()
      );
      const [updatedInvoice] = await tx
        .update(invoices)
        .set({ status: newStatus })
        .where(eq(invoices.id, input.invoiceId))
        .returning();

      // When the invoice transitions to fully paid, stamp paidAt on every
      // open chase row for it. This is what makes the chase effectiveness
      // dashboard work — without it, conversionRate is permanently 0.
      // Done inside the same txn so a payment write can't leave chase
      // analytics inconsistent with invoice state.
      if (newStatus === "paid") {
        await tx
          .update(paymentChases)
          .set({ paidAt: input.date })
          .where(and(eq(paymentChases.invoiceId, input.invoiceId), isNull(paymentChases.paidAt)));
      }

      return {
        payment,
        invoice: updatedInvoice,
        journalEntryId: entry.id,
        totalPaid: newTotalPaid,
      };
    });
  }

  /**
   * Delete a draft invoice / credit note and its draft journal entries.
   *
   * WP6: journal entries are never deleted directly. Draft entries go through
   * the ledger kernel's audited `deleteDraft` inside this transaction; posted
   * or reversed entries refuse the delete with a 409 (void or reverse the
   * document instead); void entries stay for the audit trail.
   */
  async safeDeleteInvoice(id: string, actorId: string): Promise<void> {
    await db.transaction(async (tx: typeof db) => {
      // Read invoice for company scope
      const [inv] = await tx.select().from(invoices).where(eq(invoices.id, id));
      if (!inv) {
        throw new DomainError("INVOICE_NOT_FOUND", 404, undefined, "Invoice not found");
      }

      // Find associated journal entries (any source — invoice or payment).
      const associatedEntries = await tx
        .select()
        .from(journalEntries)
        .where(and(eq(journalEntries.companyId, inv.companyId), eq(journalEntries.sourceId, id)));

      // Refuse if any entry has hit the books — caller must void/reverse instead.
      const booked = associatedEntries.filter(
        (e) => e.status === "posted" || e.status === "reversed"
      );
      if (booked.length > 0) {
        throw new DomainError(
          "INVOICE_HAS_POSTED_JE",
          409,
          { entryIds: booked.map((e) => e.id) },
          "Cannot delete a document with posted journal entries. Void it instead."
        );
      }

      // Order matters: invoice_payments references journal_entries, and
      // invoices cascades to invoice_payments. Drop the invoice first so
      // payment rows are gone before the kernel drops the draft JEs.
      await tx.delete(invoices).where(eq(invoices.id, id));
      for (const e of associatedEntries) {
        if (e.status !== "draft") continue;
        await deleteDraft(e.id, { actorId, companyId: inv.companyId, tx });
      }
    });
  }

  async getInvoicePaidTotal(invoiceId: string): Promise<number> {
    const payments = await db
      .select()
      .from(invoicePayments)
      .where(eq(invoicePayments.invoiceId, invoiceId));
    return payments.reduce((sum: number, p: InvoicePayment) => sum + p.amount, 0);
  }

  async getDueInvoicesForRecurring(): Promise<Invoice[]> {
    return await db
      .select()
      .from(invoices)
      .where(and(eq(invoices.isRecurring, true), lte(invoices.nextRecurringDate, new Date())));
  }
}
