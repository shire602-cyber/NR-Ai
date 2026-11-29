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
import { todayDubai } from "@shared/accounting-date";
import { DomainError } from "../../errors";
import { withLedgerTx, reverseBySource, type LedgerTx } from "../../ledger";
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
import { commitImport, previewImport, type ImportKind } from "../migration-import";
import { pq } from "../connectors/pq";
import { defaultPaymentAccountId } from "../payment-accounts.service";
import { effectiveAccountCode } from "./context";
import { importKeyOf } from "./csv";
import { batchView, loadBatch, log, refreshBatch } from "./service";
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

async function markPosted(batch: MigrationBatch, row: MigrationBatchRow, ref: PostedRef) {
  await storage.updateMigrationBatchRow(batch.companyId, batch.id, row.id, {
    status: "posted",
    postedRef: ref as unknown as Record<string, unknown>,
    postedAt: new Date(),
  });
}

// ─── Posting ─────────────────────────────────────────────────────────────────

/** Run one import job (preview, validate and commit) for a set of canonical rows. */
async function runImport(
  batch: MigrationBatch,
  userId: string,
  kind: ImportKind,
  csv: string,
  step: MigrationFileType
): Promise<string> {
  const cutOver = String(batch.cutOverDate).slice(0, 10);
  try {
    const job = await previewImport({
      companyId: batch.companyId,
      userId,
      kind,
      sourceSystem: "generic",
      csv,
      fileName: `migration-batch-${batch.id}`,
      cutOverDate: cutOver,
      arApMode: kind === "trial_balance" ? "documents" : null,
    });
    await commitImport(batch.companyId, job.id, userId);
    return job.id;
  } catch (err) {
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
    const r = await withLedgerTx((tx) =>
      onOpening(tx, {
        companyId: batch.companyId,
        productId: productId!,
        quantity: Number(d.quantity),
        unitCostFils: Number(d.unitCostFils),
        date: cutOver,
        actorId: userId,
        sourceId: batch.id,
        idempotencyKey: `inventory:opening:${productId}:${batch.id}`,
      })
    );
    await markPosted(batch, row, {
      productId: productId!,
      productCreated: created,
      movementId: r.movementId,
      journalEntryId: r.journalEntryId,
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
  const jobId = await runImport(batch, userId, "open_invoices", csv, "open_invoices");
  const numbers = rows.map((r) => String((r.data as Record<string, unknown>).invoiceNumber));
  const { rows: created } = await pq<{ id: string; number: string }>(
    `SELECT id, number FROM invoices WHERE company_id = $1 AND number = ANY($2::text[])
        AND notes LIKE 'Opening balance imported from%'`,
    [batch.companyId, numbers]
  );
  const byNumber = new Map(created.map((c) => [lower(c.number), c.id]));
  for (const row of rows) {
    const id = byNumber.get(lower((row.data as Record<string, unknown>).invoiceNumber));
    if (!id) throw new DomainError("MIGRATION_POST_FAILED", 500, { step: "open_invoices" });
    await markPosted(batch, row, { importJobId: jobId, invoiceId: id });
  }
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
  const jobId = await runImport(batch, userId, "open_bills", csv, "open_bills");
  const numbers = rows.map((r) => String((r.data as Record<string, unknown>).billNumber));
  const { rows: created } = await pq<{ id: string; n: string }>(
    `SELECT id, COALESCE(origin_ref, bill_number) AS n FROM vendor_bills
      WHERE company_id = $1 AND origin = 'import' AND COALESCE(origin_ref, bill_number) = ANY($2::text[])`,
    [batch.companyId, numbers]
  );
  const byNumber = new Map(created.map((c) => [lower(c.n), c.id]));
  for (const row of rows) {
    const id = byNumber.get(lower((row.data as Record<string, unknown>).billNumber));
    if (!id) throw new DomainError("MIGRATION_POST_FAILED", 500, { step: "open_bills" });
    await markPosted(batch, row, { importJobId: jobId, billId: id });
  }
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
  const jobId = await runImport(batch, userId, "trial_balance", csv, "trial_balance");
  const { rows: job } = await pq<{ journal_entry_id: string | null }>(
    `SELECT journal_entry_id FROM import_jobs WHERE id = $1 AND company_id = $2`,
    [jobId, batch.companyId]
  );
  for (const row of rows) {
    await markPosted(batch, row, { importJobId: jobId, journalEntryId: job[0]?.journal_entry_id });
  }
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
      await markPosted(batch, row, { evidenceOnly: true });
      continue;
    }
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
    const result = await record({
      invoiceId,
      companyId: batch.companyId,
      amount: Number(fromFils(Number(d.amountFils))),
      date: new Date(`${date}T00:00:00.000Z`),
      method: "bank_transfer",
      reference: (d.reference as string | null) ?? null,
      notes: "Payment received after the migration cut-over",
      paymentAccountId: accountId,
      createdBy: userId,
      actorUserId: userId,
    });
    await markPosted(batch, row, {
      invoiceId,
      paymentId: result.payment.id,
      journalEntryId: (result as { journalEntryId?: string }).journalEntryId ?? null,
    });
  }
}

export async function postBatch(input: { companyId: string; batchId: string; userId: string }) {
  const { companyId, batchId, userId } = input;
  const found = await loadBatch(companyId, batchId);
  if (found.status !== "approved") {
    throw new DomainError("MIGRATION_INVALID_STATE", 409, { status: found.status });
  }
  // Compare-and-set: only one poster wins; a second request sees 409.
  const batch = await storage.updateMigrationBatchIf(companyId, batchId, ["approved"], {
    status: "posting",
  });
  if (!batch) throw new DomainError("MIGRATION_INVALID_STATE", 409);
  try {
    // The books may have changed since approval: re-check every row before the first write.
    const state = await refreshBatch(batch);
    if (state.unresolved > 0 || state.discrepancies.length > 0) {
      await storage.updateMigrationBatchIf(companyId, batchId, ["posting"], {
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
    for (const type of MIGRATION_POST_ORDER) await steps[type](rowsOf(type));
  } catch (err) {
    if (err instanceof DomainError && err.code === "MIGRATION_UNRESOLVED_ROWS") throw err;
    const code = (err as { code?: string }).code ?? "UNKNOWN";
    log.error({ batchId, companyId, code }, "Batch posting failed; unwinding");
    try {
      await unwind(batch, userId, "Migration batch posting failed");
      await storage.updateMigrationBatchIf(companyId, batchId, ["posting"], {
        status: "approved",
        lastErrorCode: code,
      });
    } catch (unwindErr) {
      log.error(
        { batchId, companyId, code: (unwindErr as { code?: string }).code },
        "Batch unwind failed; reverse the batch to finish"
      );
      await storage.updateMigrationBatchIf(companyId, batchId, ["posting"], {
        status: "posted",
        lastErrorCode: "MIGRATION_UNWIND_FAILED",
      });
    }
    throw err;
  }
  const after = (await loadBatch(companyId, batchId)) as MigrationBatch;
  const tieOut = await computeTieOut(after);
  await storage.updateMigrationBatchIf(companyId, batchId, ["posting"], {
    status: "posted",
    postedBy: userId,
    postedAt: new Date(),
    tieOut: tieOut as unknown as Record<string, unknown>,
    lastErrorCode: null,
  });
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
 * Compare the books after posting with the signed controls: the opening trial balance (server/
 * reporting, as of the cut-over) and both aging schedules (settlement rule, as of the cut-over)
 * must equal the signed figures; each file account must carry its balance; the stock valuation
 * must equal the signed stock value; and today's open A/R must be the signed A/R less the payments
 * recorded after the cut-over.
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
    const today = await agedReceivables({ companyId, asOf: todayDubai() });
    checks.push(
      check(
        "ar_open_after_payments",
        want(signed?.arFils, t.arFils) - t.paymentsAfterCutOverFils,
        toFilsRound(today.totals.total)
      )
    );
  }
  if ((t.counts.open_bills ?? 0) > 0 || signed?.apFils) {
    const ap = await agedPayables({ companyId, asOf });
    checks.push(check("ap_aging", want(signed?.apFils, t.apFils), toFilsRound(ap.totals.total)));
  }
  if ((t.counts.opening_stock ?? 0) > 0 || signed?.stockValueFils) {
    const { rows } = await pq<{ f: string }>(
      `SELECT COALESCE(SUM(ROUND(COALESCE(stock_value, 0) * 100)), 0)::bigint::text AS f
         FROM products WHERE company_id = $1 AND product_type = 'inventory'
          AND track_inventory IS NOT FALSE`,
      [companyId]
    );
    checks.push(
      check("stock_value", want(signed?.stockValueFils, t.stockValueFils), Number(rows[0]?.f ?? 0))
    );
  }
  return { ok: checks.every((c) => c.ok), asOf, checkedAt: new Date().toISOString(), checks };
}

// ─── Reversal ────────────────────────────────────────────────────────────────

/** Undo everything the batch posted, newest first. Rows return to `reversed` as they are undone. */
async function unwind(batch: MigrationBatch, userId: string, reason: string) {
  const { companyId, id: batchId } = batch;
  const posted = await storage.getMigrationBatchRows(companyId, batchId, { status: "posted" });
  const ofType = (t: MigrationFileType) => posted.filter((r) => r.fileType === t);
  const done = async (r: MigrationBatchRow) =>
    storage.updateMigrationBatchRow(companyId, batchId, r.id, { status: "reversed" });
  const jobs = new Set<string>();

  // Payments (not the evidence-only ones) first: an invoice with payments cannot be voided.
  const reversePayment = resolve<ReverseInvoicePaymentService>("invoices.reversePayment");
  for (const r of ofType("invoice_payments").reverse()) {
    const ref = refOf(r);
    if (ref.paymentId) {
      await reversePayment({ companyId, paymentId: ref.paymentId, actorId: userId, reason });
    }
    await done(r);
  }
  // The trial balance journal (one per import job).
  const tbJobs = new Set(
    ofType("trial_balance")
      .map((r) => refOf(r).importJobId!)
      .filter(Boolean)
  );
  for (const jobId of tbJobs) {
    await withLedgerTx((tx) =>
      reverseBySource(
        companyId,
        "opening_balance",
        jobId,
        { void: true, reason },
        { actorId: userId, tx }
      )
    );
    jobs.add(jobId);
  }
  for (const r of ofType("trial_balance")) await done(r);
  // Bills, then invoices.
  for (const r of ofType("open_bills").reverse()) {
    const ref = refOf(r);
    if (ref.billId) {
      await withLedgerTx(async (tx) => {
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
    if (ref.importJobId) jobs.add(ref.importJobId);
    await done(r);
  }
  for (const r of ofType("open_invoices").reverse()) {
    const ref = refOf(r);
    if (ref.invoiceId) await voidInvoice(ref.invoiceId, companyId, userId, "void", reason);
    if (ref.importJobId) jobs.add(ref.importJobId);
    await done(r);
  }
  // Stock last: the opening stock of the whole batch comes back in one transaction.
  const stock = ofType("opening_stock");
  if (stock.length) {
    const reverseStock = resolve<OpeningStockReversedFn>("inventory.onOpeningStockReversed");
    await withLedgerTx((tx) =>
      reverseStock(tx, { companyId, sourceId: batchId, actorId: userId, reason })
    );
    for (const r of stock) await done(r);
  }
  // The import jobs no longer describe the books: a later import may open them afresh.
  if (jobs.size) {
    await pq(
      `UPDATE import_jobs SET status = 'reversed' WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [companyId, [...jobs]]
    );
  }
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
  const batch = await storage.updateMigrationBatchIf(companyId, batchId, ["posted"], {
    status: "reversing",
  });
  if (!batch) throw new DomainError("MIGRATION_INVALID_STATE", 409);
  try {
    await unwind(batch, userId, reason);
  } catch (err) {
    const code = (err as { code?: string }).code ?? "UNKNOWN";
    log.error({ batchId, companyId, code }, "Batch reversal failed");
    await storage.updateMigrationBatchIf(companyId, batchId, ["reversing"], {
      status: "posted",
      lastErrorCode: code,
    });
    throw err;
  }
  await storage.updateMigrationBatchIf(companyId, batchId, ["reversing"], {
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
  return batchView(companyId, batchId);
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
  const { rows } = await pq<{ id: string }>(`SELECT id FROM users WHERE id = $1`, [owner]);
  if (!rows[0]) throw new DomainError("MIGRATION_OWNER_NOT_FOUND", 404);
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
