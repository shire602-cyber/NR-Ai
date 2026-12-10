// DatabaseStorage part: Receipts and atomic receipt posting / revision / split.
// Domain classes are chained with `extends` and composed into DatabaseStorage in
// server/storage.ts (R20-09); import `storage` from "./storage", not these classes.

import {
  receipts,
  vendorBills,
  type InsertReceipt,
  type JournalEntry,
  type Receipt,
} from "@shared/schema";
import { db, rowsFromResult, type AppDatabase } from "../db";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { DomainError } from "../errors";
import { legacyLinesToInput } from "../ledger/legacy";
import { postJournal, reverseBySource, withLedgerTx } from "../ledger";
import type {
  MerchantExpenseAccountUsage,
  PostReceiptAtomicArgs,
  ReceiptDetail,
  ReceiptSummary,
  ReconcileScanReceipt,
  ReviseReceiptAtomicArgs,
  SplitReceiptAtomicArgs,
} from "./types";
import { SalesStorage } from "./sales";

export type { ReceiptDetail, ReceiptSummary };

const receiptSummarySelect = {
  id: receipts.id,
  companyId: receipts.companyId,
  merchant: receipts.merchant,
  invoiceNumber: receipts.invoiceNumber,
  date: receipts.date,
  amount: receipts.amount,
  vatAmount: receipts.vatAmount,
  currency: receipts.currency,
  exchangeRateSource: receipts.exchangeRateSource,
  captureId: receipts.captureId,
  exchangeRate: receipts.exchangeRate,
  baseCurrencyAmount: receipts.baseCurrencyAmount,
  category: receipts.category,
  accountId: receipts.accountId,
  paymentAccountId: receipts.paymentAccountId,
  posted: receipts.posted,
  autoPosted: receipts.autoPosted,
  classifierMethod: receipts.classifierMethod,
  reverseCharge: receipts.reverseCharge,
  journalEntryId: receipts.journalEntryId,
  imagePath: receipts.imagePath,
  supplierTrn: receipts.supplierTrn,
  contentSha256: receipts.contentSha256,
  fileMime: receipts.fileMime,
  fileSize: receipts.fileSize,
  uploadedBy: receipts.uploadedBy,
  createdAt: receipts.createdAt,
  hasImage: sql<boolean>`(coalesce(${receipts.imagePath}, '') <> '' or coalesce(${receipts.imageData}, '') <> '')`,
};

const receiptDetailSelect = {
  ...receiptSummarySelect,
  rawText: receipts.rawText,
  lines: receipts.lines,
};

export class ReceiptStorage extends SalesStorage {
  // Receipts
  /** Unscoped lookup — caller MUST authorise via hasCompanyAccess. */
  async getReceiptById(id: string): Promise<Receipt | undefined> {
    const [receipt] = await db.select().from(receipts).where(eq(receipts.id, id));
    return receipt || undefined;
  }

  async getReceipt(id: string, companyId: string): Promise<Receipt | undefined> {
    const [receipt] = await db
      .select()
      .from(receipts)
      .where(and(eq(receipts.id, id), eq(receipts.companyId, companyId)));
    return receipt || undefined;
  }

  async createReceipt(
    insertReceipt: InsertReceipt,
    exec: Pick<AppDatabase, "insert"> = db
  ): Promise<Receipt> {
    const [receipt] = await exec.insert(receipts).values(insertReceipt).returning();
    return receipt;
  }

  async getCapturedReceipt(companyId: string, captureId: string): Promise<Receipt | undefined> {
    const [receipt] = await db
      .select()
      .from(receipts)
      .where(and(eq(receipts.companyId, companyId), eq(receipts.captureId, captureId)));
    return receipt;
  }

  /** T-293: the company's receipt created from this exact file content, if any. */
  async getReceiptIdByContentSha256(
    companyId: string,
    contentSha256: string
  ): Promise<string | undefined> {
    const [row] = await db
      .select({ id: receipts.id })
      .from(receipts)
      .where(and(eq(receipts.companyId, companyId), eq(receipts.contentSha256, contentSha256)))
      .orderBy(receipts.createdAt)
      .limit(1);
    return row?.id;
  }

  /**
   * T-302: insert a receipt unless the company already has one for this content hash. Takes the
   * same per-(company, hash) advisory lock as createCapturedReceipt, rechecks under it and inserts
   * in the one short transaction (no OCR/AI inside), so two intake runs that raced past an expired
   * claim lease cannot both create a receipt. `created: false` returns the existing row's id.
   */
  async createReceiptOnceByContentSha256(
    data: InsertReceipt & { contentSha256: string }
  ): Promise<{ receiptId: string; created: boolean }> {
    return withLedgerTx(async (tx) => {
      await tx.execute(
        sql`SELECT pg_advisory_xact_lock(hashtext(${data.companyId}), hashtext(${data.contentSha256}))`
      );
      const [existing] = await tx
        .select({ id: receipts.id })
        .from(receipts)
        .where(
          and(
            eq(receipts.companyId, data.companyId),
            eq(receipts.contentSha256, data.contentSha256)
          )
        )
        .orderBy(receipts.createdAt)
        .limit(1);
      if (existing) return { receiptId: existing.id, created: false };
      const [created] = await tx.insert(receipts).values(data).returning({ id: receipts.id });
      return { receiptId: created.id, created: true };
    });
  }

  async createCapturedReceipt(
    data: InsertReceipt,
    confirmDuplicate: boolean,
    signal?: AbortSignal
  ) {
    return withLedgerTx(async (tx) => {
      signal?.throwIfAborted();
      if (data.contentSha256) {
        await tx.execute(
          sql`SELECT pg_advisory_xact_lock(hashtext(${data.companyId}), hashtext(${data.contentSha256}))`
        );
      }
      if (data.captureId) {
        const [existing] = await tx
          .select()
          .from(receipts)
          .where(
            and(eq(receipts.companyId, data.companyId), eq(receipts.captureId, data.captureId))
          );
        if (existing) return { receipt: existing, replay: true };
      }
      if (data.contentSha256 && !confirmDuplicate) {
        const [duplicate] = await tx
          .select({
            id: receipts.id,
            merchant: receipts.merchant,
            amount: receipts.amount,
            date: receipts.date,
          })
          .from(receipts)
          .where(
            and(
              eq(receipts.companyId, data.companyId),
              eq(receipts.contentSha256, data.contentSha256)
            )
          )
          .limit(1);
        if (duplicate) return { duplicate };
      }
      signal?.throwIfAborted();
      const [created] = await tx
        .insert(receipts)
        .values(data)
        .onConflictDoNothing({ target: [receipts.companyId, receipts.captureId] })
        .returning();
      signal?.throwIfAborted();
      if (created) return { receipt: created, replay: false };
      const [existing] = await tx
        .select()
        .from(receipts)
        .where(
          and(eq(receipts.companyId, data.companyId), eq(receipts.captureId, data.captureId!))
        );
      if (!existing) throw new DomainError("RECEIPT_NOT_FOUND", 409);
      return { receipt: existing, replay: true };
    });
  }

  async getReceiptsByCompanyId(companyId: string): Promise<Receipt[]> {
    return await db
      .select()
      .from(receipts)
      .where(eq(receipts.companyId, companyId))
      .orderBy(desc(receipts.createdAt));
  }

  async listReceiptSummariesByCompanyId(companyId: string): Promise<ReceiptSummary[]> {
    return await db
      .select(receiptSummarySelect)
      .from(receipts)
      .where(eq(receipts.companyId, companyId))
      .orderBy(desc(receipts.createdAt));
  }

  async getReceiptDetailForCompany(
    companyId: string,
    id: string
  ): Promise<ReceiptDetail | undefined> {
    const [receipt] = await db
      .select(receiptDetailSelect)
      .from(receipts)
      .where(and(eq(receipts.id, id), eq(receipts.companyId, companyId)));
    return receipt || undefined;
  }

  /** Narrow unposted receipt projection for AI reconcile (newest first; NULL posted = unposted). */
  async getUnpostedReceiptsForReconcileScan(companyId: string): Promise<ReconcileScanReceipt[]> {
    return await db
      .select({
        id: receipts.id,
        merchant: receipts.merchant,
        amount: receipts.amount,
        date: receipts.date,
      })
      .from(receipts)
      .where(
        and(eq(receipts.companyId, companyId), sql`coalesce(${receipts.posted}, false) = false`)
      )
      .orderBy(desc(receipts.createdAt));
  }

  /**
   * Aggregate expense-account line usage across a company's receipts matching `merchant`
   * (case-insensitive, non-null merchant and journal_entry_id). Distinct journal entries avoid
   * double-counting a shared entry while `receiptCount` keeps the matched-receipt denominator.
   */
  async getMerchantExpenseAccountUsage(
    companyId: string,
    merchant: string,
    limit: number = 3
  ): Promise<MerchantExpenseAccountUsage> {
    const result = await db.execute(sql`
      WITH matched_receipts AS (
        SELECT journal_entry_id
        FROM receipts
        WHERE company_id = ${companyId}
          AND merchant IS NOT NULL
          AND lower(merchant) = lower(${merchant})
          AND journal_entry_id IS NOT NULL
      ),
      receipt_total AS (
        SELECT count(*)::int AS receipt_count
        FROM matched_receipts
      ),
      distinct_entries AS (
        SELECT DISTINCT journal_entry_id
        FROM matched_receipts
      ),
      account_usage AS (
        SELECT jl.account_id AS account_id, count(*)::int AS line_count
        FROM distinct_entries de
        JOIN journal_lines jl ON jl.entry_id = de.journal_entry_id
        JOIN accounts a ON a.id = jl.account_id
        WHERE a.company_id = ${companyId}
          AND a.type = 'expense'
        GROUP BY jl.account_id
        ORDER BY count(*) DESC, jl.account_id ASC
        LIMIT ${limit}
      )
      SELECT rt.receipt_count, au.account_id, au.line_count
      FROM receipt_total rt
      LEFT JOIN account_usage au ON true
      ORDER BY au.line_count DESC NULLS LAST, au.account_id ASC NULLS LAST
    `);
    const rows = rowsFromResult<{
      receipt_count: number | string;
      account_id: string | null;
      line_count: number | string | null;
    }>(result);
    const receiptCount = Number(rows[0]?.receipt_count ?? 0);
    const accounts: Array<{ accountId: string; count: number }> = [];
    for (const row of rows) {
      if (row.account_id !== null && row.line_count !== null) {
        accounts.push({ accountId: row.account_id, count: Number(row.line_count) });
      }
    }
    return { receiptCount, accounts };
  }

  async updateReceipt(
    id: string,
    companyId: string,
    data: Partial<InsertReceipt>
  ): Promise<Receipt> {
    const [receipt] = await db
      .update(receipts)
      .set(data)
      .where(and(eq(receipts.id, id), eq(receipts.companyId, companyId)))
      .returning();
    if (!receipt) {
      throw new Error("Receipt not found");
    }
    return receipt;
  }

  /** Update only while the receipt is still unposted (a posted receipt is immutable, R05-01). */
  async updateReceiptIfUnposted(
    id: string,
    companyId: string,
    data: Partial<InsertReceipt>,
    tx?: typeof db
  ): Promise<Receipt> {
    const [receipt] = await (tx ?? db)
      .update(receipts)
      .set(data)
      .where(
        and(eq(receipts.id, id), eq(receipts.companyId, companyId), eq(receipts.posted, false))
      )
      .returning();
    if (receipt) return receipt;
    const existing = await this.getReceipt(id, companyId);
    if (!existing) throw new DomainError("RECEIPT_NOT_FOUND", 404);
    throw new DomainError(
      "RECEIPT_POSTED",
      409,
      { receiptId: id, journalEntryId: existing.journalEntryId },
      "This receipt is posted and cannot be edited. Use POST /api/receipts/:id/revise."
    );
  }

  /**
   * Post a receipt exactly once. The claim is a conditional UPDATE ... WHERE posted = false
   * RETURNING inside the same ledger transaction as the kernel post (server/ledger postJournal),
   * so concurrent posts produce one entry and a failure leaves the receipt unposted (R05-02).
   */
  async postReceiptAtomic(
    args: PostReceiptAtomicArgs,
    outer?: typeof db
  ): Promise<{ receipt: Receipt; entry: JournalEntry }> {
    return await withLedgerTx(async (tx: typeof db) => {
      const [claimed] = await tx
        .update(receipts)
        .set({
          posted: true,
          exchangeRate: args.exchangeRate,
          exchangeRateSource: args.exchangeRateSource,
          baseCurrencyAmount: args.baseCurrencyAmount,
          accountId: args.accountId,
          paymentAccountId: args.paymentAccountId,
        })
        .where(
          and(
            eq(receipts.id, args.receiptId),
            eq(receipts.companyId, args.companyId),
            eq(receipts.posted, false)
          )
        )
        .returning();
      if (!claimed) {
        const [existing] = await tx
          .select()
          .from(receipts)
          .where(and(eq(receipts.id, args.receiptId), eq(receipts.companyId, args.companyId)));
        if (!existing) throw new DomainError("RECEIPT_NOT_FOUND", 404);
        throw new DomainError(
          "RECEIPT_POSTED",
          409,
          { receiptId: args.receiptId, journalEntryId: existing.journalEntryId },
          "Receipt has already been posted"
        );
      }
      // T-1073: a receipt turned into a bill is booked by that bill (the claim above holds the
      // receipt row, the same lock POST /bills/from-receipt takes). Only a VOID bill frees the
      // receipt: a rejected bill can be resubmitted and approved. Manual post and autopilot both
      // come through here.
      const [billed] = await tx
        .select({ id: vendorBills.id })
        .from(vendorBills)
        .where(
          and(
            eq(vendorBills.companyId, args.companyId),
            eq(vendorBills.origin, "receipt"),
            eq(vendorBills.originRef, args.receiptId),
            ne(vendorBills.status, "void")
          )
        )
        .limit(1);
      if (billed) {
        throw new DomainError(
          "RECEIPT_HAS_BILL",
          409,
          { billId: billed.id },
          "This receipt has a bill. Resubmit or void that bill instead of posting the receipt"
        );
      }
      const { entry } = await postJournal(
        {
          companyId: args.companyId,
          date: args.entryDate,
          memo: args.memo,
          memoKey: args.memoKey ?? null,
          memoParams: args.memoParams ?? null,
          status: "posted",
          source: "receipt",
          sourceId: args.receiptId,
          allowFutureDate: true,
          lines: legacyLinesToInput(args.lines),
        },
        { actorId: args.userId, tx }
      );
      const [receipt] = await tx
        .update(receipts)
        .set({ journalEntryId: entry.id })
        .where(eq(receipts.id, args.receiptId))
        .returning();
      return { receipt, entry };
    }, outer);
  }

  /**
   * Revise a posted receipt: reverse its journal entries (server/ledger reverseBySource) and post
   * the corrected one in a single ledger transaction. The receipt row is locked so two revisions
   * cannot interleave.
   */
  async reviseReceiptAtomic(
    args: ReviseReceiptAtomicArgs,
    outer?: typeof db
  ): Promise<{ receipt: Receipt; entry: JournalEntry; reversal: JournalEntry }> {
    return await withLedgerTx(async (tx: typeof db) => {
      const [locked] = await tx
        .select()
        .from(receipts)
        .where(and(eq(receipts.id, args.receiptId), eq(receipts.companyId, args.companyId)))
        .for("update");
      if (!locked) throw new DomainError("RECEIPT_NOT_FOUND", 404);
      if (!locked.posted || !locked.journalEntryId) {
        throw new DomainError(
          "RECEIPT_NOT_POSTED",
          409,
          { receiptId: args.receiptId },
          "Only a posted receipt can be revised. Edit unposted receipts with PUT."
        );
      }
      if (locked.journalEntryId !== args.expectedEntryId) {
        throw new DomainError(
          "RECEIPT_POSTED",
          409,
          undefined,
          "The receipt changed. Reload it before revising."
        );
      }
      // T-1073: a revision reverses this receipt's journal, which would leave a bank line matched
      // to a reversed entry. The entry row is locked first (applyMatch takes bank line, then
      // entry), so a match racing this call either shows below or finds the entry reversed and
      // fails. Unmatch in Bank reconciliation first.
      await tx.execute(
        sql`SELECT id FROM journal_entries
             WHERE id = ${locked.journalEntryId} AND company_id = ${args.companyId} FOR UPDATE`
      );
      const matched = rowsFromResult(
        await tx.execute(
          sql`SELECT 1 FROM bank_transaction_matches
               WHERE company_id = ${args.companyId} AND journal_entry_id = ${locked.journalEntryId}
                 AND status IN ('active', 'pending') LIMIT 1`
        )
      );
      if (matched.length > 0) {
        throw new DomainError(
          "RECEIPT_BANK_MATCHED",
          409,
          { receiptId: args.receiptId },
          "This receipt is matched to a bank transaction. Unmatch it in Bank reconciliation, edit the receipt, then match it again."
        );
      }
      const ctx = { actorId: args.userId, tx, companyId: args.companyId };
      const reversed = await reverseBySource(
        args.companyId,
        "receipt",
        args.receiptId,
        { date: args.reversalDate ?? null, reason: args.reason ?? "Receipt revised" },
        ctx
      );
      const reversal =
        reversed.find((r) => r.original.id === locked.journalEntryId)?.reversal ??
        reversed[0]?.reversal;
      if (!reversal) throw new DomainError("RECEIPT_JOURNAL_MISSING", 409);

      const [updated] = await tx
        .update(receipts)
        .set(args.patch)
        .where(eq(receipts.id, args.receiptId))
        .returning();
      const { entry } = await postJournal(
        {
          companyId: args.companyId,
          date: args.entryDate,
          memo: args.memo,
          memoKey: args.memoKey ?? null,
          memoParams: args.memoParams ?? null,
          status: "posted",
          source: "receipt",
          sourceId: args.receiptId,
          allowFutureDate: true,
          lines: legacyLinesToInput(args.buildLines(updated)),
        },
        ctx
      );
      const [receipt] = await tx
        .update(receipts)
        .set({ journalEntryId: entry.id })
        .where(eq(receipts.id, args.receiptId))
        .returning();
      return { receipt, entry, reversal };
    }, outer);
  }

  /** Split an unposted multi-receipt upload into separate receipts (the source row is replaced). */
  async splitReceiptAtomic(args: SplitReceiptAtomicArgs, outer?: typeof db): Promise<Receipt[]> {
    return await withLedgerTx(async (tx: typeof db) => {
      const [source] = await tx
        .select()
        .from(receipts)
        .where(and(eq(receipts.id, args.receiptId), eq(receipts.companyId, args.companyId)))
        .for("update");
      if (!source) throw new DomainError("RECEIPT_NOT_FOUND", 404);
      if (source.posted) {
        throw new DomainError("RECEIPT_POSTED", 409, undefined, "A posted receipt cannot be split");
      }
      const { id: _id, createdAt: _createdAt, ...inherited } = source;
      const created: Receipt[] = [];
      for (const part of args.parts) {
        const [row] = await tx
          .insert(receipts)
          .values({
            ...inherited,
            lines: null,
            journalEntryId: null,
            posted: false,
            autoPosted: false,
            // Parts share the stored image; content hash is cleared so duplicate detection
            // does not treat the parts as one upload.
            contentSha256: null,
            captureId: null,
            ...part,
          })
          .returning();
        created.push(row);
      }
      await tx.delete(receipts).where(eq(receipts.id, args.receiptId));
      return created;
    }, outer);
  }

  /** Whether any of the company's receipts still points at this stored file (split parts share it). */
  async isReceiptImageReferenced(companyId: string, imagePath: string): Promise<boolean> {
    const [row] = await db
      .select({ id: receipts.id })
      .from(receipts)
      .where(and(eq(receipts.companyId, companyId), eq(receipts.imagePath, imagePath)))
      .limit(1);
    return row !== undefined;
  }

  /**
   * Delete an unposted receipt. The `posted = false` predicate is evaluated against the locked
   * row, so a delete racing /post either wins before the post claims it or deletes nothing.
   * Returns false when no row was deleted (missing, other tenant, or posted).
   */
  async deleteReceipt(id: string, companyId: string, tx?: typeof db): Promise<boolean> {
    const rows = await (tx ?? db)
      .delete(receipts)
      .where(
        and(eq(receipts.id, id), eq(receipts.companyId, companyId), eq(receipts.posted, false))
      )
      .returning({ id: receipts.id });
    return rows.length > 0;
  }
}
