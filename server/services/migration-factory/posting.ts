/**
 * B3 migration factory: posting, tie-out, reversal and sign-off.
 *
 * Posting goes only through the seams the platform already has, in this order (stock first
 * because the trial balance checks it):
 *
 *   opening_stock     inventory.onOpeningStock (stock in + Dr Inventory / Cr 3040, kernel journal)
 *   open_invoices     the migration import commit: one issued invoice per open document at its
 *   open_bills        outstanding amount plus Dr A/R / Cr 3040 (Dr 3040 / Cr A/P), kernel journal
 *   trial_balance     the migration import commit in 'documents' mode: one balanced opening
 *                     journal; the lines A/R, A/P and inventory carry move to 3040, so nothing is
 *                     counted twice and 3040 nets to zero once every document is in
 *   invoice_payments  invoices.recordPayment for payments dated after the cut-over; payments dated
 *                     on or before it are already inside the outstanding amount (evidence only)
 *
 * Re-posting the same rows is a no-op: an import key can be posted once per company (partial
 * unique index), and a row whose key was posted is a `duplicate`, never posted again.
 *
 * A step that fails unwinds what the batch already posted, then the batch returns to `approved`
 * with the failure code. Reversal runs the same unwind (kernel reversals through reverseBySource,
 * the payment, invoice and stock seams) and frees the import keys.
 */
import { eq } from "drizzle-orm";
import { DomainError } from "../../errors";
import { withLedgerTx, reverseBySource, type LedgerTx } from "../../ledger";
import { findPgError } from "../../ledger/tx";
import { assertPeriodNotLocked } from "../period-lock.service";
import {
  documentAmountBaseFilsSql,
  localDateSql,
  PAYMENT_REVERSAL_METHOD,
  receivableSettlementPartsSql,
  receivableStatusSql,
} from "../../reporting/settlement";
import { assertNoDeliveredEInvoice, assertNoOutstandingEInvoiceHandoff } from "../einvoice/store";
import { db } from "../../db";
import { transitionRow } from "../../ledger/state-machines";
import { resolve } from "../../platform/service-registry";
import { agedPayables, agedReceivables, trialBalance } from "../../reporting";
import { storage } from "../../storage";
import { fromFils } from "../../../shared/money";
import { MIGRATION_POST_ORDER, type MigrationFileType } from "../../../shared/migration-factory";
import type { MigrationBatch, MigrationBatchRow } from "../../../shared/schema";
import { recordAudit } from "../audit.service";
import { billMachine, reverseBillJournal, txRows, vendorBillsTable } from "../bill-posting.service";
import type {
  RecordInvoicePaymentService,
  ReverseInvoicePaymentService,
} from "../invoice-payment.service";
import { voidInvoice } from "../invoice-posting.service";
import {
  commitImport,
  previewImport,
  type ImportKind,
  type OpenDocumentHook,
} from "../migration-import";
import { pq } from "../connectors/pq";
import { defaultPaymentAccountId } from "../payment-accounts.service";
import { effectiveAccountCode } from "./context";
import { importKeyOf } from "./csv";
import { assertOwnerEligible, batchView, loadBatch, log, refreshBatch } from "./service";
import type { SignedControls } from "./controls";

type OpeningStockFn = (
  tx: LedgerTx,
  args: {
    companyId: string;
    productId: string;
    quantity: number;
    unitCostFils: number;
    date: string;
    actorId: string;
    sourceId?: string | null;
    idempotencyKey?: string | null;
  }
) => Promise<{ movementId: string; journalEntryId: string | null }>;
type OpeningStockReversedFn = (
  tx: LedgerTx,
  args: { companyId: string; sourceId: string; actorId: string; reason?: string | null }
) => Promise<{ reversed: number }>;

const lower = (v: unknown) =>
  String(v ?? "")
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ");
const quote = (v: unknown) => `"${String(v ?? "").replace(/"/g, '""')}"`;
const csvOf = (header: string[], lines: unknown[][]) =>
  [header.map(quote).join(","), ...lines.map((l) => l.map(quote).join(","))].join("\n");

interface PostedRef {
  evidenceOnly?: boolean;
  importJobId?: string;
  invoiceId?: string;
  billId?: string;
  paymentId?: string;
  journalEntryId?: string | null;
  productId?: string;
  productCreated?: boolean;
  movementId?: string;
}

const refOf = (r: MigrationBatchRow): PostedRef => (r.postedRef ?? {}) as PostedRef;

/**
 * Record what a row created. Called inside the transaction that wrote it (stock, documents,
 * payments), so a row is `posted` exactly when its write is committed and nothing is orphaned.
 */
async function markPosted(
  batch: MigrationBatch,
  row: MigrationBatchRow,
  ref: PostedRef,
  tx?: LedgerTx
) {
  await storage.updateMigrationBatchRow(
    batch.companyId,
    batch.id,
    row.id,
    {
      status: "posted",
      postedRef: ref as unknown as Record<string, unknown>,
      postedAt: new Date(),
    },
    tx
  );
}

/** How long a posting or reversing claim may sit without a heartbeat before it is stale. */
export const DEFAULT_CLAIM_TIMEOUT_MS = 15 * 60_000;
/** A smaller timeout would let the sweep unwind a live posting; tests alone may go below it. */
export const MIN_CLAIM_TIMEOUT_MS = 60_000;
export const claimTimeoutMs = () => {
  const raw = process.env.MIGRATION_CLAIM_TIMEOUT_MS;
  const n = Number(raw);
  if (!raw || !Number.isFinite(n) || n < 0) return DEFAULT_CLAIM_TIMEOUT_MS;
  return process.env.NODE_ENV === "test" ? n : Math.max(n, MIN_CLAIM_TIMEOUT_MS);
};

/** The import jobs of a batch carry its id in their file name (a durable link for unwinding). */
const jobFileName = (batchId: string) => `migration-batch-${batchId}`;

/** Leave posting/reversing: the claim time is cleared with the status change. */
const release = async (
  batch: MigrationBatch,
  from: readonly string[],
  patch: Partial<MigrationBatch>
) => {
  const released = await storage.updateMigrationBatchIf(
    batch.companyId,
    batch.id,
    from,
    { claimedAt: null, ...patch },
    undefined,
    batch.attempt
  );
  // Fenced by the attempt: a reclaimed batch is the recoverer's, so a stale holder changes nothing.
  if (!released) throw new DomainError("MIGRATION_CLAIM_LOST", 409);
  return released;
};

/**
 * Heartbeat and fence in one statement: refresh the claim time only while the batch is still
 * `posting` under this poster's `attempt` (a reclaim bumps the attempt), else MIGRATION_CLAIM_LOST.
 * Inside a write transaction it also holds the batch row until that transaction ends, so a
 * concurrent reclaim waits for the write and every later write sees the new attempt and aborts.
 */
async function holdClaim(
  batch: MigrationBatch,
  tx?: LedgerTx,
  status: "posting" | "reversing" = "posting"
): Promise<void> {
  const text = `UPDATE migration_batches SET claimed_at = now()
      WHERE id = $1 AND company_id = $2 AND status = $3 AND attempt = $4 RETURNING id`;
  const params = [batch.id, batch.companyId, status, batch.attempt];
  const rows = tx ? await txRows<{ id: string }>(tx, text, params) : (await pq(text, params)).rows;
  if (!rows.length) throw new DomainError("MIGRATION_CLAIM_LOST", 409);
}

/**
 * Take the per-company claim (a partial unique index allows one posting or reversing batch per
 * company): another active batch is refused with MIGRATION_ANOTHER_BATCH_ACTIVE.
 */
async function claim(
  companyId: string,
  batchId: string,
  from: readonly string[],
  to: "posting" | "reversing",
  patch: Partial<MigrationBatch> = {}
): Promise<MigrationBatch | undefined> {
  try {
    return await storage.updateMigrationBatchIf(companyId, batchId, from, {
      ...patch,
      status: to,
      claimedAt: new Date(),
    });
  } catch (err) {
    const pg = findPgError(err, "23505");
    if (pg && String(pg.constraint || pg.detail || "").includes("uq_migration_batches_active")) {
      throw new DomainError("MIGRATION_ANOTHER_BATCH_ACTIVE", 409);
    }
    throw err;
  }
}

// ─── Posting ─────────────────────────────────────────────────────────────────

/** Run one import job (preview, validate and commit) for a set of canonical rows. */
async function runImport(
  batch: MigrationBatch,
  userId: string,
  kind: ImportKind,
  csv: string,
  step: MigrationFileType,
  onDocument?: OpenDocumentHook,
  beforeOpeningWrite?: (tx: LedgerTx) => Promise<void>
): Promise<string> {
  const cutOver = String(batch.cutOverDate).slice(0, 10);
  try {
    const job = await previewImport({
      companyId: batch.companyId,
      userId,
      kind,
      sourceSystem: "generic",
      csv,
      fileName: jobFileName(batch.id),
      cutOverDate: cutOver,
      arApMode: kind === "trial_balance" ? "documents" : null,
    });
    await commitImport(batch.companyId, job.id, userId, { onDocument, beforeOpeningWrite });
    return job.id;
  } catch (err) {
    // Losing the claim is not a failed import: the recoverer owns the batch now.
    if (err instanceof DomainError && err.code === "MIGRATION_CLAIM_LOST") throw err;
    const e = err as {
      code?: string;
      details?: { issues?: Array<{ code: string; row: number | null }> };
    };
    // Codes and row numbers only: the issue messages quote the customer's data.
    const issues = (e.details?.issues ?? []).map((i) => ({ code: i.code, row: i.row }));
    throw new DomainError("MIGRATION_POST_FAILED", 422, {
      step,
      causeCode: e.code ?? "UNKNOWN",
      issues,
    });
  }
}

async function postStock(batch: MigrationBatch, userId: string, rows: MigrationBatchRow[]) {
  const cutOver = String(batch.cutOverDate).slice(0, 10);
  const onOpening = resolve<OpeningStockFn>("inventory.onOpeningStock");
  for (const row of rows) {
    const d = row.data as Record<string, unknown>;
    const sku = String(d.sku);
    let productId: string | null = null;
    let created = false;
    const { rows: found } = await pq<{ id: string }>(
      `SELECT id FROM products WHERE company_id = $1 AND lower(sku) = lower($2) LIMIT 1`,
      [batch.companyId, sku]
    );
    if (found[0]) productId = found[0].id;
    else {
      const p = await storage.createProduct({
        companyId: batch.companyId,
        name: String(d.name),
        sku,
        unitPrice: 0,
        costPrice: Number(fromFils(Number(d.unitCostFils))),
        productType: "inventory",
        trackInventory: true,
        currentStock: 0,
      } as Parameters<typeof storage.createProduct>[0]);
      productId = p.id;
      created = true;
    }
    // The key is per attempt: the kernel replays a voided entry for a reused key, so stock posted
    // again after an unwind would otherwise sit on hand with no 1070 posting. The row is marked in
    // the same transaction as the movement.
    await withLedgerTx(async (tx) => {
      await holdClaim(batch, tx);
      const r = await onOpening(tx, {
        companyId: batch.companyId,
        productId: productId!,
        quantity: Number(d.quantity),
        unitCostFils: Number(d.unitCostFils),
        date: cutOver,
        actorId: userId,
        sourceId: batch.id,
        idempotencyKey: `inventory:opening:${productId}:${row.id}:${batch.attempt}`,
      });
      await markPosted(
        batch,
        row,
        {
          productId: productId!,
          productCreated: created,
          movementId: r.movementId,
          journalEntryId: r.journalEntryId,
        },
        tx
      );
    });
  }
}

async function postInvoices(batch: MigrationBatch, userId: string, rows: MigrationBatchRow[]) {
  if (!rows.length) return;
  const csv = csvOf(
    ["Invoice Number", "Invoice Date", "Due Date", "Customer", "Total", "Amount Due", "Currency"],
    rows.map((r) => {
      const d = r.data as Record<string, unknown>;
      return [
        d.invoiceNumber,
        d.invoiceDate,
        d.dueDate ?? "",
        d.customerName,
        fromFils(Number(d.totalFils)),
        fromFils(Number(d.outstandingFils)),
        "AED",
      ];
    })
  );
  await runDocumentImport(batch, userId, "open_invoices", csv, rows, "invoice");
}

/**
 * Import open documents. All documents of the file are created in ONE transaction (T-1074A) and
 * each row is marked posted in that same transaction, so a failure rolls back every document and
 * every mark: nothing is left half posted, and the step can simply be run again.
 */
async function runDocumentImport(
  batch: MigrationBatch,
  userId: string,
  kind: "open_invoices" | "open_bills",
  csv: string,
  rows: MigrationBatchRow[],
  docKind: "invoice" | "bill"
) {
  const field = docKind === "invoice" ? "invoiceNumber" : "billNumber";
  const byNumber = new Map(rows.map((r) => [lower((r.data as Record<string, unknown>)[field]), r]));
  const marked = new Set<string>();
  const onDocument: OpenDocumentHook = async (tx, doc) => {
    await holdClaim(batch, tx);
    const row = byNumber.get(lower(doc.number));
    // A document that matches no batch row would be live and owned by nobody: roll it back.
    if (!row) throw new DomainError("MIGRATION_POST_FAILED", 500, { step: kind });
    await markPosted(
      batch,
      row,
      {
        importJobId: doc.jobId,
        ...(docKind === "invoice" ? { invoiceId: doc.id } : { billId: doc.id }),
      },
      tx
    );
    marked.add(row.id);
  };
  await runImport(batch, userId, kind, csv, kind, onDocument);
  if (marked.size !== rows.length)
    throw new DomainError("MIGRATION_POST_FAILED", 500, { step: kind });
}

async function postBills(batch: MigrationBatch, userId: string, rows: MigrationBatchRow[]) {
  if (!rows.length) return;
  const csv = csvOf(
    ["Bill Number", "Bill Date", "Due Date", "Vendor", "Total", "Amount Due", "Currency"],
    rows.map((r) => {
      const d = r.data as Record<string, unknown>;
      return [
        d.billNumber,
        d.billDate,
        d.dueDate ?? "",
        d.vendorName,
        fromFils(Number(d.totalFils)),
        fromFils(Number(d.outstandingFils)),
        "AED",
      ];
    })
  );
  await runDocumentImport(batch, userId, "open_bills", csv, rows, "bill");
}

async function postTrialBalance(batch: MigrationBatch, userId: string, rows: MigrationBatchRow[]) {
  if (!rows.length) return;
  const csv = csvOf(
    ["Account Code", "Account Name", "Debit", "Credit"],
    rows.map((r) => {
      const d = r.data as Record<string, unknown>;
      return [
        effectiveAccountCode({ data: d, resolution: r.resolution as never }),
        d.accountName ?? "",
        fromFils(Number(d.debitFils)),
        fromFils(Number(d.creditFils)),
      ];
    })
  );
  await holdClaim(batch);
  const jobId = await runImport(
    batch,
    userId,
    "trial_balance",
    csv,
    "trial_balance",
    undefined,
    (tx) => holdClaim(batch, tx)
  );
  const { rows: job } = await pq<{ journal_entry_id: string | null }>(
    `SELECT journal_entry_id FROM import_jobs WHERE id = $1 AND company_id = $2`,
    [jobId, batch.companyId]
  );
  await withLedgerTx(async (tx) => {
    await holdClaim(batch, tx);
    for (const row of rows) {
      await markPosted(
        batch,
        row,
        { importJobId: jobId, journalEntryId: job[0]?.journal_entry_id },
        tx
      );
    }
  });
}

async function postPayments(batch: MigrationBatch, userId: string, rows: MigrationBatchRow[]) {
  if (!rows.length) return;
  const cutOver = String(batch.cutOverDate).slice(0, 10);
  const record = resolve<RecordInvoicePaymentService>("invoices.recordPayment");
  for (const row of rows) {
    const d = row.data as Record<string, unknown>;
    const date = String(d.paymentDate);
    if (date <= cutOver) {
      // Received before the cut-over: already inside the outstanding amount and the bank balance.
      await withLedgerTx(async (tx) => {
        await holdClaim(batch, tx);
        await markPosted(batch, row, { evidenceOnly: true }, tx);
      });
      continue;
    }
    await holdClaim(batch);
    const invoiceKey = importKeyOf(batch.companyId, "open_invoices", lower(d.invoiceNumber));
    const posted = await storage.getPostedMigrationKeys(batch.companyId, [invoiceKey]);
    const invoiceId = (posted.get(invoiceKey)?.postedRef as PostedRef | undefined)?.invoiceId;
    if (!invoiceId)
      throw new DomainError("MIGRATION_POST_FAILED", 500, { step: "invoice_payments" });
    let accountId: string | null = null;
    if (d.paymentAccountCode) {
      const { rows: a } = await pq<{ id: string }>(
        `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
        [batch.companyId, String(d.paymentAccountCode)]
      );
      accountId = a[0]?.id ?? null;
    } else accountId = await defaultPaymentAccountId(batch.companyId);
    if (!accountId) throw new DomainError("MIGRATION_NO_PAYMENT_ACCOUNT", 422);
    // The payment and the row's mark commit together.
    await withLedgerTx(async (tx) => {
      await holdClaim(batch, tx);
      const result = await record({
        invoiceId,
        companyId: batch.companyId,
        amount: Number(fromFils(Number(d.amountFils))),
        date: new Date(`${date}T00:00:00.000Z`),
        method: "bank_transfer",
        reference: (d.reference as string | null) ?? null,
        notes: "Payment received after the migration cut-over",
        paymentAccountId: accountId!,
        createdBy: userId,
        actorUserId: userId,
        tx,
      });
      await markPosted(
        batch,
        row,
        {
          invoiceId,
          paymentId: result.payment.id,
          journalEntryId: (result as { journalEntryId?: string }).journalEntryId ?? null,
        },
        tx
      );
    });
  }
}

export async function postBatch(input: { companyId: string; batchId: string; userId: string }) {
  const { companyId, batchId, userId } = input;
  const found = await loadBatch(companyId, batchId);
  if (found.status !== "approved") {
    throw new DomainError("MIGRATION_INVALID_STATE", 409, { status: found.status });
  }
  // Compare-and-set claim: only one poster wins (a second request sees 409), and only one batch
  // per company may post or reverse at a time (partial unique index).
  const batch = await claim(companyId, batchId, ["approved"], "posting", {
    attempt: found.attempt + 1,
  });
  if (!batch) throw new DomainError("MIGRATION_INVALID_STATE", 409);
  try {
    // The books may have changed since approval: re-check every row before the first write.
    const state = await refreshBatch(batch);
    if (state.unresolved > 0 || state.discrepancies.length > 0) {
      await release(batch, ["posting"], {
        status: "mapping",
        approvedBy: null,
        approvedAt: null,
        draftPlan: null,
      });
      throw new DomainError("MIGRATION_UNRESOLVED_ROWS", 422, { unresolved: state.unresolved });
    }
    const all = await storage.getMigrationBatchRows(companyId, batchId, { status: "valid" });
    const rowsOf = (t: MigrationFileType) => all.filter((r) => r.fileType === t);
    const steps: Record<MigrationFileType, (rows: MigrationBatchRow[]) => Promise<void>> = {
      opening_stock: (rows) => postStock(batch, userId, rows),
      open_invoices: (rows) => postInvoices(batch, userId, rows),
      open_bills: (rows) => postBills(batch, userId, rows),
      trial_balance: (rows) => postTrialBalance(batch, userId, rows),
      invoice_payments: (rows) => postPayments(batch, userId, rows),
    };
    for (const type of MIGRATION_POST_ORDER) {
      await holdClaim(batch);
      await steps[type](rowsOf(type));
      await holdClaim(batch);
    }
  } catch (err) {
    if (err instanceof DomainError && err.code === "MIGRATION_UNRESOLVED_ROWS") throw err;
    // The claim was taken over (a reclaim): the recoverer unwinds; this poster must not touch it.
    if (err instanceof DomainError && err.code === "MIGRATION_CLAIM_LOST") throw err;
    await failPosting(batch, userId, (err as { code?: string }).code ?? "UNKNOWN");
    throw err;
  }
  await holdClaim(batch);
  const after = (await loadBatch(companyId, batchId)) as MigrationBatch;
  // Every step committed. A tie-out that cannot even be computed must not leave the batch in
  // `posting` for the sweep to unwind a fully posted batch: it is `posted` with the error
  // recorded, and sign-off recomputes the tie-out (and refuses until it passes).
  let tieOut: TieOutResult;
  let tieOutError: string | null = null;
  try {
    tieOut = await computeTieOut(after);
  } catch (err) {
    tieOutError = (err as { code?: string }).code ?? "MIGRATION_TIE_OUT_ERROR";
    log.error({ batchId, companyId, code: tieOutError }, "Tie-out failed after posting");
    tieOut = {
      ok: false,
      asOf: String(batch.cutOverDate).slice(0, 10),
      checkedAt: new Date().toISOString(),
      checks: [],
    };
  }
  const released = await storage.updateMigrationBatchIf(
    companyId,
    batchId,
    ["posting"],
    {
      claimedAt: null,
      status: "posted",
      postedBy: userId,
      postedAt: new Date(),
      tieOut: tieOut as unknown as Record<string, unknown>,
      lastErrorCode: tieOutError,
    },
    undefined,
    batch.attempt
  );
  // Fenced by the attempt: a reclaimed batch is the recoverer's; nothing is audited as posted.
  if (!released) throw new DomainError("MIGRATION_CLAIM_LOST", 409);
  log.info({ batchId, companyId, tieOutOk: tieOut.ok }, "Batch posted");
  await recordAudit({
    userId,
    companyId,
    action: "migration_batch.posted",
    entityType: "migration_batch",
    entityId: batchId,
    after: { tieOutOk: tieOut.ok },
  });
  return batchView(companyId, batchId);
}

/**
 * A posting that failed or stalled: unwind everything the batch owns, then return it to
 * `approved` with the cause. When the unwind itself fails the batch is `posted` with
 * MIGRATION_UNWIND_FAILED, so a reversal finishes the job.
 */
async function failPosting(batch: MigrationBatch, userId: string, code: string) {
  const { companyId, id: batchId } = batch;
  // Only the holder of the current claim unwinds (the poster, or the recoverer after its reclaim).
  await holdClaim(batch);
  log.error({ batchId, companyId, code }, "Batch posting failed; unwinding");
  try {
    await unwind(batch, userId, "Migration batch posting failed", "valid", "posting");
    await release(batch, ["posting"], { status: "approved", lastErrorCode: code });
  } catch (unwindErr) {
    // Lost the claim mid-unwind: the newer holder owns the batch; touch nothing more.
    if (unwindErr instanceof DomainError && unwindErr.code === "MIGRATION_CLAIM_LOST") {
      throw unwindErr;
    }
    log.error(
      { batchId, companyId, code: (unwindErr as { code?: string }).code },
      "Batch unwind failed; reverse the batch to finish"
    );
    await release(batch, ["posting"], {
      status: "posted",
      lastErrorCode: "MIGRATION_UNWIND_FAILED",
    });
  }
}

// ─── Tie-out ─────────────────────────────────────────────────────────────────

export interface TieOutCheck {
  code: string;
  expectedFils: number;
  actualFils: number;
  differenceFils: number;
  ok: boolean;
  /** Account code for per-account checks. */
  account?: string;
}

export interface TieOutResult {
  ok: boolean;
  asOf: string;
  checkedAt: string;
  checks: TieOutCheck[];
}

const toFilsRound = (aed: number) => Math.round(aed * 100);

const check = (code: string, expected: number, actual: number, account?: string): TieOutCheck => ({
  code,
  expectedFils: expected,
  actualFils: actual,
  differenceFils: actual - expected,
  ok: expected === actual,
  ...(account ? { account } : {}),
});

/**
 * Open base-currency fils of the batch's invoices as of the cut-over or its last payment date,
 * and the fils of the batch's own post-cut-over payments that no longer stand as of that date
 * (deleted, or voided with a kept row plus a 'payment_reversal' row dated on or before it, T-122).
 * A voided own receipt counts on neither side of the tie-out.
 */
async function batchInvoiceOpenFils(
  batch: MigrationBatch,
  rows: ReadonlyArray<{ fileType: string; status: string; data: Record<string, unknown> }>
): Promise<{ openFils: number; voidedAfterCutOverFils: number }> {
  const cutOver = String(batch.cutOverDate).slice(0, 10);
  let asOf = cutOver;
  for (const r of rows) {
    if (r.fileType !== "invoice_payments" || (r.status !== "posted" && r.status !== "valid"))
      continue;
    const d = String(r.data.paymentDate ?? "");
    if (d > asOf) asOf = d;
  }
  const invoiceIds = await batchInvoiceIds(batch);
  const ownRows = (
    await storage.getMigrationBatchRows(batch.companyId, batch.id, { status: "posted" })
  )
    .filter((r) => r.fileType === "invoice_payments")
    .map((r) => ({ id: refOf(r).paymentId, data: r.data as Record<string, unknown> }))
    .filter((r): r is { id: string; data: Record<string, unknown> } => !!r.id);
  const { rows: standing } = await pq<{ id: string }>(
    `SELECT p.id::text AS id FROM invoice_payments p
      WHERE p.company_id = $1 AND p.id = ANY($2::uuid[]) AND ${localDateSql("p.date")} <= $3::date
        AND NOT EXISTS (
          SELECT 1 FROM invoice_payments rv
           WHERE rv.company_id = p.company_id AND rv.invoice_id = p.invoice_id
             AND rv.method = '${PAYMENT_REVERSAL_METHOD}' AND rv.reference = p.id::text
             AND ${localDateSql("rv.date")} <= $3::date)`,
    [batch.companyId, ownRows.map((r) => r.id), asOf]
  );
  const ownPayments = standing.map((r) => r.id);
  const standingIds = new Set(ownPayments);
  const voidedAfterCutOverFils = ownRows
    .filter((r) => !standingIds.has(r.id) && String(r.data.paymentDate ?? "") > cutOver)
    .reduce((sum, r) => sum + Number(r.data.amountFils ?? 0), 0);
  // The batch's own figure: its invoices' totals less its own receipts up to `asOf`. Credit
  // notes, applied credits and ordinary receipts recorded later on a batch invoice are other
  // activity, not part of this migration, so they cannot fail the tie-out; an invoice that is no
  // longer receivable (voided by hand) still does.
  const { rows: found } = await pq<{ f: string }>(
    `SELECT COALESCE(SUM(${documentAmountBaseFilsSql("i.total", "i")}
              - COALESCE((SELECT SUM(${documentAmountBaseFilsSql("p.amount", "i")})
                            FROM invoice_payments p
                           WHERE p.invoice_id = i.id AND p.company_id = i.company_id
                             AND p.id = ANY($4::uuid[])
                             AND ${localDateSql("p.date")} <= $3::date), 0)), 0)::text AS f
       FROM invoices i
      WHERE i.company_id = $1 AND i.id = ANY($2::uuid[]) AND ${receivableStatusSql("i")}`,
    [batch.companyId, invoiceIds, asOf, ownPayments]
  );
  return { openFils: Number(found[0]?.f ?? 0), voidedAfterCutOverFils };
}

async function batchInvoiceIds(batch: MigrationBatch): Promise<string[]> {
  const posted = await storage.getMigrationBatchRows(batch.companyId, batch.id, {
    status: "posted",
  });
  return posted
    .filter((r) => r.fileType === "open_invoices")
    .map((r) => refOf(r).invoiceId)
    .filter((id): id is string => !!id);
}

/**
 * Compare the books after posting with the signed controls: the opening trial balance (server/
 * reporting, as of the cut-over) and both aging schedules (settlement rule, as of the cut-over)
 * must equal the signed figures; each file account must carry its balance; the stock valuation
 * must equal the signed stock value (the batch's own movements); and the batch's own invoices,
 * open as of its last payment, must be the signed A/R less the payments recorded after the
 * cut-over. Nothing here depends on today's books, so later activity never blocks sign-off.
 */
export async function computeTieOut(batch: MigrationBatch): Promise<TieOutResult> {
  const companyId = batch.companyId;
  const asOf = String(batch.cutOverDate).slice(0, 10);
  const state = await refreshBatch(batch, { persist: false });
  const signed = (batch.controls ?? null) as SignedControls | null;
  const t = state.totals;
  const want = (v: number | null | undefined, computed: number) =>
    v === null || v === undefined ? computed : v;
  const checks: TieOutCheck[] = [];
  const hasTb = (t.counts.trial_balance ?? 0) > 0;
  if (hasTb) {
    const tb = await trialBalance({ companyId, to: asOf });
    let debit = 0;
    let credit = 0;
    const actualByCode = new Map<string, number>();
    for (const r of tb.rows) {
      debit += toFilsRound(r.debitBalance);
      credit += toFilsRound(r.creditBalance);
      actualByCode.set(r.accountCode, toFilsRound(r.debitBalance) - toFilsRound(r.creditBalance));
    }
    checks.push(check("tb_debit_total", want(signed?.tbDebitFils, t.tbDebitFils), debit));
    checks.push(check("tb_credit_total", want(signed?.tbCreditFils, t.tbCreditFils), credit));
    const expectedByCode = new Map<string, number>();
    for (const r of state.rows) {
      if (r.fileType !== "trial_balance" || (r.status !== "posted" && r.status !== "valid"))
        continue;
      const code = effectiveAccountCode(r);
      expectedByCode.set(
        code,
        (expectedByCode.get(code) ?? 0) + Number(r.data.debitFils) - Number(r.data.creditFils)
      );
    }
    for (const [code, expected] of expectedByCode) {
      // 3040 Opening Balance Equity nets the documents' offsets; it is checked as a whole below.
      if (code === "3040") continue;
      const actual = actualByCode.get(code) ?? 0;
      if (expected !== actual) checks.push(check("tb_account_balance", expected, actual, code));
    }
  }
  if ((t.counts.open_invoices ?? 0) > 0 || signed?.arFils) {
    const ar = await agedReceivables({ companyId, asOf });
    checks.push(check("ar_aging", want(signed?.arFils, t.arFils), toFilsRound(ar.totals.total)));
    // The batch's own invoices, settled up to its last payment date: later normal activity (new
    // invoices, later receipts) cannot change this figure.
    const own = await batchInvoiceOpenFils(batch, state.rows);
    checks.push(
      check(
        "ar_open_after_payments",
        want(signed?.arFils, t.arFils) - (t.paymentsAfterCutOverFils - own.voidedAfterCutOverFils),
        own.openFils
      )
    );
  }
  if ((t.counts.open_bills ?? 0) > 0 || signed?.apFils) {
    const ap = await agedPayables({ companyId, asOf });
    checks.push(check("ap_aging", want(signed?.apFils, t.apFils), toFilsRound(ap.totals.total)));
  }
  if ((t.counts.opening_stock ?? 0) > 0 || signed?.stockValueFils) {
    // The batch's own opening movements, not the whole stock valuation of today.
    const { rows } = await pq<{ f: string }>(
      `SELECT COALESCE(SUM(ROUND(COALESCE(total_cost, 0) * 100)), 0)::bigint::text AS f
         FROM inventory_movements
        WHERE company_id = $1 AND source_type = 'opening' AND source_id = $2
          AND reversed_by_movement_id IS NULL AND reverses_movement_id IS NULL`,
      [companyId, batch.id]
    );
    checks.push(
      check("stock_value", want(signed?.stockValueFils, t.stockValueFils), Number(rows[0]?.f ?? 0))
    );
  }
  return { ok: checks.every((c) => c.ok), asOf, checkedAt: new Date().toISOString(), checks };
}

// ─── Reversal ────────────────────────────────────────────────────────────────

interface UnwindBlocker {
  reason:
    | "invoice_payments"
    | "invoice_credits"
    | "einvoice_handoff"
    | "asset_disposal"
    | "bill_payments"
    | "bill_state"
    | "stock_moved"
    | "period_locked";
  count?: number;
}

/**
 * Everything that would make a reversal fail half way, found before the first reversal. It mirrors
 * the guards of the void paths the unwind uses: `voidInvoice` (payments, credit notes and applied
 * credits through the settlement rule, an e-invoice submission in flight, an asset-disposal
 * invoice) and the bill void (payments, and a status the bill machine can void). Also stock that
 * has moved since it was opened, and a locked period on any date the unwind posts on. Nothing is
 * changed here.
 */
async function findUnwindBlockers(batch: MigrationBatch): Promise<UnwindBlocker[]> {
  const { companyId, id: batchId } = batch;
  const posted = await storage.getMigrationBatchRows(companyId, batchId, { status: "posted" });
  const blockers: UnwindBlocker[] = [];
  const ofType = (t: MigrationFileType) => posted.filter((r) => r.fileType === t);
  const idsOf = (t: MigrationFileType, pick: (ref: PostedRef) => string | undefined) =>
    ofType(t)
      .map((r) => pick(refOf(r)))
      .filter((id): id is string => !!id);
  const count = async (text: string, params: unknown[]) =>
    Number((await pq<{ n: string }>(text, params)).rows[0]?.n ?? 0);
  const invoiceIds = idsOf("open_invoices", (r) => r.invoiceId);
  const ownPayments = idsOf("invoice_payments", (r) => r.paymentId);
  const lockDates = new Set<string>([String(batch.cutOverDate).slice(0, 10)]);
  if (invoiceIds.length) {
    const n = await count(
      `SELECT COUNT(*)::text AS n FROM invoice_payments
        WHERE company_id = $1 AND invoice_id = ANY($2::uuid[]) AND NOT (id = ANY($3::uuid[]))
          AND invoice_id NOT IN (SELECT id FROM invoices WHERE company_id = $1 AND status = 'void')
          AND (method = '${PAYMENT_REVERSAL_METHOD}' AND reference = ANY($4::text[])) IS NOT TRUE`,
      [companyId, invoiceIds, ownPayments, ownPayments]
    );
    if (n > 0) blockers.push({ reason: "invoice_payments", count: n });
    // Credit notes and applied credits, by the gross rule voidInvoice itself uses (creditNoted, not the net `credited`).
    const parts = receivableSettlementPartsSql("si");
    const credits = await count(
      `SELECT COUNT(*)::text AS n FROM invoices si
        WHERE si.company_id = $1 AND si.id = ANY($2::uuid[])
          AND (${parts.creditNoted} > 0 OR ${parts.applied} > 0)`,
      [companyId, invoiceIds]
    );
    if (credits > 0) blockers.push({ reason: "invoice_credits", count: credits });
    // T-331/T-358: voidInvoice refuses an invoice with an e-invoice submission in flight or one the
    // ASP holds (credit note only); the unwind voids invoices last, so find those here rather than
    // leave a half-reversed batch. Already-void invoices are skipped (nothing left to void) and
    // each invoice counts once however many conditions it meets.
    const live = await pq<{ id: string }>(
      `SELECT id FROM invoices WHERE company_id = $1 AND id = ANY($2::uuid[]) AND status <> 'void'`,
      [companyId, invoiceIds]
    );
    let handoff = 0;
    for (const { id } of live.rows) {
      const blocked = async (check: () => Promise<void>, code: string) => {
        try {
          await check();
          return false;
        } catch (err) {
          if ((err as { code?: string }).code !== code) throw err;
          return true;
        }
      };
      if (
        (await blocked(
          () => assertNoOutstandingEInvoiceHandoff(companyId, id, db),
          "EINVOICE_SUBMISSION_IN_PROGRESS"
        )) ||
        (await blocked(
          () => assertNoDeliveredEInvoice(db, companyId, "invoice", id),
          "EINVOICE_VOID_REQUIRES_CREDIT_NOTE"
        ))
      )
        handoff++;
    }
    if (handoff > 0) blockers.push({ reason: "einvoice_handoff", count: handoff });
    const disposals = await count(
      `SELECT COUNT(*)::text AS n FROM fixed_assets
        WHERE company_id = $1 AND disposal_invoice_id = ANY($2::uuid[]) AND status = 'disposed'`,
      [companyId, invoiceIds]
    );
    if (disposals > 0) blockers.push({ reason: "asset_disposal", count: disposals });
    const dates = await pq<{ d: string }>(
      `SELECT DISTINCT to_char(date, 'YYYY-MM-DD') AS d FROM invoices
        WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [companyId, invoiceIds]
    );
    for (const r of dates.rows) lockDates.add(r.d);
  }
  const billIds = idsOf("open_bills", (r) => r.billId);
  if (billIds.length) {
    const n = await count(
      `SELECT COUNT(*)::text AS n FROM bill_payments WHERE bill_id = ANY($1::uuid[])`,
      [billIds]
    );
    if (n > 0) blockers.push({ reason: "bill_payments", count: n });
    const bills = await pq<{ status: string; d: string }>(
      `SELECT status, to_char(bill_date, 'YYYY-MM-DD') AS d FROM vendor_bills
        WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [companyId, billIds]
    );
    const stuck = bills.rows.filter(
      (b) => b.status !== "void" && !billMachine.can(b.status as never, "void" as never)
    ).length;
    if (stuck > 0) blockers.push({ reason: "bill_state", count: stuck });
    for (const b of bills.rows) lockDates.add(b.d);
  }
  const productIds = idsOf("opening_stock", (r) => r.productId);
  if (productIds.length) {
    // Movements that predate the batch (a product that already existed) are not "moved since".
    const n = await count(
      `SELECT COUNT(DISTINCT product_id)::text AS n FROM inventory_movements
        WHERE company_id = $1 AND product_id = ANY($2::uuid[])
          AND reversed_by_movement_id IS NULL AND reverses_movement_id IS NULL
          AND created_at >= $4
          AND NOT (COALESCE(source_type, '') = 'opening' AND source_id = $3)`,
      [companyId, productIds, batchId, batch.createdAt]
    );
    if (n > 0) blockers.push({ reason: "stock_moved", count: n });
  }
  if (ownPayments.length) {
    const pays = await pq<{ d: string }>(
      `SELECT DISTINCT to_char(date, 'YYYY-MM-DD') AS d FROM invoice_payments
        WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [companyId, ownPayments]
    );
    for (const r of pays.rows) lockDates.add(r.d);
  }
  if (posted.some((r) => r.fileType !== "invoice_payments")) {
    for (const d of [...lockDates].sort()) {
      try {
        await assertPeriodNotLocked(companyId, new Date(`${d}T00:00:00.000Z`));
      } catch (err) {
        // Only a locked period is a blocker; any other failure is a real error, not a refusal.
        if ((err as { code?: string }).code !== "PERIOD_LOCKED") throw err;
        blockers.push({ reason: "period_locked" });
        break;
      }
    }
  }
  return blockers;
}

/**
 * Undo everything the batch owns, newest first. What it owns is found without trusting a final
 * status: rows are marked inside the transaction that wrote them, and the trial balance journals
 * are found through the batch's import jobs. Rows return to `reversed` as they are undone.
 */
async function unwind(
  batch: MigrationBatch,
  userId: string,
  reason: string,
  rowsBecome: "reversed" | "valid",
  claimStatus: "posting" | "reversing"
) {
  const { companyId, id: batchId } = batch;
  // Fence: only the holder of the current claim (this attempt, this status) may undo anything.
  const hold = (tx?: LedgerTx) => holdClaim(batch, tx, claimStatus);
  const posted = await storage.getMigrationBatchRows(companyId, batchId, { status: "posted" });
  const ofType = (t: MigrationFileType) => posted.filter((r) => r.fileType === t);
  // A reversal ends the rows (`reversed`, their keys are free again); an unwound failed posting
  // returns them to `valid` so the same approved batch can post again.
  const done = async (r: MigrationBatchRow, tx?: LedgerTx) =>
    storage.updateMigrationBatchRow(
      companyId,
      batchId,
      r.id,
      rowsBecome === "valid"
        ? { status: "valid", postedRef: null, postedAt: null }
        : { status: "reversed" },
      tx
    );

  // Payments (not the evidence-only ones) first: an invoice with payments cannot be voided.
  const reversePayment = resolve<ReverseInvoicePaymentService>("invoices.reversePayment");
  for (const r of ofType("invoice_payments").reverse()) {
    const ref = refOf(r);
    await withLedgerTx(async (tx) => {
      await hold(tx);
      if (ref.paymentId) {
        await reversePayment({ companyId, paymentId: ref.paymentId, actorId: userId, reason, tx });
      }
      await done(r, tx);
    });
  }
  await hold();
  // The trial balance journals (one per import job of the batch), whether or not their rows were
  // marked before a failure.
  const { rows: tbJobRows } = await pq<{ id: string }>(
    `SELECT id FROM import_jobs WHERE company_id = $1 AND kind = 'trial_balance' AND file_name = $2`,
    [companyId, jobFileName(batchId)]
  );
  const tbJobs = new Set([
    ...tbJobRows.map((j) => j.id),
    ...ofType("trial_balance")
      .map((r) => refOf(r).importJobId!)
      .filter(Boolean),
  ]);
  for (const jobId of tbJobs) {
    await withLedgerTx(async (tx) => {
      await hold(tx);
      await reverseBySource(
        companyId,
        "opening_balance",
        jobId,
        { void: true, reason },
        { actorId: userId, tx }
      );
    });
  }
  for (const r of ofType("trial_balance")) await done(r);
  // Bills, then invoices.
  for (const r of ofType("open_bills").reverse()) {
    const ref = refOf(r);
    if (ref.billId) {
      await withLedgerTx(async (tx) => {
        await hold(tx);
        const [bill] = await txRows<{ id: string; company_id: string; status: string }>(
          tx,
          `SELECT id, company_id, status FROM vendor_bills WHERE id = $1 AND company_id = $2 FOR UPDATE`,
          [ref.billId, companyId]
        );
        if (!bill || bill.status === "void") return;
        const paid = await txRows<{ n: string }>(
          tx,
          `SELECT COUNT(*)::text AS n FROM bill_payments WHERE bill_id = $1`,
          [bill.id]
        );
        if (Number(paid[0]?.n ?? 0) > 0) {
          throw new DomainError(
            "BILL_HAS_PAYMENTS",
            409,
            undefined,
            "Void the bill's payments first"
          );
        }
        await reverseBillJournal(tx, bill, userId, { void: true, reason });
        const row = await transitionRow(
          tx,
          vendorBillsTable,
          bill.id,
          bill.status as never,
          "void",
          { voidedBy: userId, voidedAt: new Date(), statusReason: reason },
          { machine: billMachine, where: eq(vendorBillsTable.companyId, companyId) }
        );
        if (!row) throw new DomainError("BILL_STATE_CHANGED", 409);
      });
    }
    await done(r);
  }
  for (const r of ofType("open_invoices").reverse()) {
    const ref = refOf(r);
    if (ref.invoiceId) {
      // The void also frees the invoice number, in the same transaction (invoice service).
      await hold();
      await voidInvoice(ref.invoiceId, companyId, userId, "void", reason, { freeNumber: true });
    }
    await done(r);
  }
  // Stock last: the opening stock of the whole batch comes back in one transaction.
  const stock = ofType("opening_stock");
  if (stock.length) {
    const reverseStock = resolve<OpeningStockReversedFn>("inventory.onOpeningStockReversed");
    await withLedgerTx(async (tx) => {
      await hold(tx);
      await reverseStock(tx, { companyId, sourceId: batchId, actorId: userId, reason });
    });
    for (const r of stock) await done(r);
  }
  // The import jobs no longer describe the books: a later import may open them afresh.
  await hold();
  await pq(
    `UPDATE import_jobs SET status = 'reversed'
      WHERE company_id = $1 AND file_name = $2 AND status IN ('committed', 'committing')`,
    [companyId, jobFileName(batchId)]
  );
}

export async function reverseBatch(input: {
  companyId: string;
  batchId: string;
  userId: string;
  reason: string;
}) {
  const { companyId, batchId, userId, reason } = input;
  const found = await loadBatch(companyId, batchId);
  // A signed-off migration is final: reversing it would undo what the customer signed.
  if (found.status !== "posted" || found.completedAt) {
    throw new DomainError("MIGRATION_INVALID_STATE", 409, { status: found.status });
  }
  // Every blocker is found before the first reversal: refuse whole, change nothing.
  const blockers = await findUnwindBlockers(found);
  if (blockers.length) throw new DomainError("MIGRATION_UNWIND_BLOCKED", 409, { blockers });
  const batch = await claim(companyId, batchId, ["posted"], "reversing");
  if (!batch) throw new DomainError("MIGRATION_INVALID_STATE", 409);
  await finishReversal(batch, userId, reason);
  return batchView(companyId, batchId);
}

async function finishReversal(batch: MigrationBatch, userId: string, reason: string) {
  const { companyId, id: batchId } = batch;
  try {
    await unwind(batch, userId, reason, "reversed", "reversing");
  } catch (err) {
    const code = (err as { code?: string }).code ?? "UNKNOWN";
    // Lost the claim: the newer holder owns the batch; nothing is released or audited here.
    if (code === "MIGRATION_CLAIM_LOST") throw err;
    log.error({ batchId, companyId, code }, "Batch reversal failed");
    await release(batch, ["reversing"], { status: "posted", lastErrorCode: code });
    throw err;
  }
  await release(batch, ["reversing"], {
    status: "reversed",
    reversedBy: userId,
    reversedAt: new Date(),
    reverseReason: reason,
    lastErrorCode: null,
    tieOut: null,
  });
  log.info({ batchId, companyId }, "Batch reversed");
  await recordAudit({
    userId,
    companyId,
    action: "migration_batch.reversed",
    entityType: "migration_batch",
    entityId: batchId,
    after: { reason },
  });
}

/**
 * Recover a batch stuck in `posting` or `reversing` (a restart or crash mid-run): once its claim
 * has had no heartbeat for MIGRATION_CLAIM_TIMEOUT_MS, a stalled posting is unwound back to
 * `approved` and a stalled reversal is finished. A live claim is refused.
 */
export async function recoverBatch(input: { companyId: string; batchId: string; userId: string }) {
  const { companyId, batchId, userId } = input;
  const found = await loadBatch(companyId, batchId);
  if (found.status !== "posting" && found.status !== "reversing") {
    throw new DomainError("MIGRATION_INVALID_STATE", 409, { status: found.status });
  }
  const cutoff = new Date(Date.now() - claimTimeoutMs());
  const batch = await storage.reclaimStaleMigrationBatch(companyId, batchId, cutoff);
  if (!batch) throw new DomainError("MIGRATION_CLAIM_NOT_STALE", 409);
  log.warn({ batchId, companyId, status: batch.status }, "Recovering a stalled batch");
  if (batch.status === "posting") {
    await failPosting(batch, userId, "MIGRATION_POST_INTERRUPTED");
  } else {
    await finishReversal(batch, userId, batch.reverseReason ?? "Recovered a stalled reversal");
  }
  await recordAudit({
    userId,
    companyId,
    action: "migration_batch.recovered",
    entityType: "migration_batch",
    entityId: batchId,
    after: { from: found.status },
  });
  return batchView(companyId, batchId);
}

/** Job sweep: recover every stale posting or reversing batch (one failure never stops it). */
export async function recoverStaleBatches(): Promise<{ recovered: number; failed: number }> {
  const stale = await storage.listStaleMigrationBatches(new Date(Date.now() - claimTimeoutMs()));
  let recovered = 0;
  let failed = 0;
  for (const b of stale) {
    const actor = b.approvedBy ?? b.postedBy ?? b.createdBy;
    if (!actor) {
      failed++;
      continue;
    }
    try {
      await recoverBatch({ companyId: b.companyId, batchId: b.id, userId: actor });
      recovered++;
    } catch (err) {
      failed++;
      log.error(
        { batchId: b.id, companyId: b.companyId, code: (err as { code?: string }).code },
        "Stale batch recovery failed"
      );
    }
  }
  return { recovered, failed };
}

// ─── Sign-off and capacity ───────────────────────────────────────────────────

export async function completeBatch(input: {
  companyId: string;
  batchId: string;
  userId: string;
  actualHours: number;
  waitHours: number;
  implementationOwnerUserId?: string | null;
}) {
  const batch = await loadBatch(input.companyId, input.batchId);
  if (batch.status !== "posted" || batch.completedAt) {
    throw new DomainError("MIGRATION_INVALID_STATE", 409, { status: batch.status });
  }
  // Sign-off needs the books to tie to the signed controls: re-check now, not the stored result.
  const tieOut = await computeTieOut(batch);
  await storage.updateMigrationBatchIf(batch.companyId, batch.id, ["posted"], {
    tieOut: tieOut as unknown as Record<string, unknown>,
  });
  if (!tieOut.ok) {
    throw new DomainError("MIGRATION_TIE_OUT_NOT_PASSED", 409, {
      failing: tieOut.checks.filter((c) => !c.ok),
    });
  }
  const owner = input.implementationOwnerUserId ?? batch.implementationOwnerUserId;
  if (!owner) throw new DomainError("MIGRATION_OWNER_REQUIRED", 422);
  await assertOwnerEligible(batch.companyId, owner);
  const done = await storage.updateMigrationBatchIf(batch.companyId, batch.id, ["posted"], {
    actualHours: input.actualHours.toFixed(2),
    waitHours: input.waitHours.toFixed(2),
    implementationOwnerUserId: owner,
    completedAt: new Date(),
    completedBy: input.userId,
  });
  if (!done) throw new DomainError("MIGRATION_INVALID_STATE", 409);
  await recordAudit({
    userId: input.userId,
    companyId: input.companyId,
    action: "migration_batch.completed",
    entityType: "migration_batch",
    entityId: batch.id,
    after: { actualHours: input.actualHours, waitHours: input.waitHours },
  });
  return batchView(input.companyId, batch.id);
}

/**
 * Capacity actuals for the operations dashboard (C4 reads this): batches created and completed
 * in [from, to), total estimated hours (of the completed ones), total actual and wait hours, and
 * the same per implementation owner. Platform-wide unless `companyId` is given.
 */
export function migrationCapacityActuals(range: { from: Date; to: Date; companyId?: string }) {
  return storage.migrationCapacityActuals(range);
}
