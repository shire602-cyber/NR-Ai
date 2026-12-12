/**
 * Vendor bill lifecycle services (W3-B): create / edit / revise bills, payments with
 * payment-date FX and realised gain/loss (R14-05), payment void, vendor prepayments, debit notes
 * (vendor credits), batch payment export, recurring bills, inbound drafts.
 *
 * Every write that has a ledger effect runs in ONE withLedgerTx transaction: the sub-ledger rows
 * and the kernel journal commit together, so a journal failure rolls the payment back (R04-13).
 * Amounts are integer fils; comparisons are exact (no tolerance, R04-14).
 *
 * Registered services (server/platform/service-registry):
 *   "bills.recordPayment"        → recordBillPayment
 *   "bills.createDraftFromInbound" → createDraftFromInbound
 */
import { journalLine, journalMemo } from "@shared/journal-memo";
import { todayDubai } from "@shared/accounting-date";
import {
  billLineAmount,
  hasStoredBillQuantityPrecision,
  isBillWideReverseCharge,
  isLegacyBill,
} from "@shared/bill-line-edit";
import { createHash } from "node:crypto";
import type { Request } from "express";
import { eq } from "drizzle-orm";
import { db, pool } from "../db";
import { assertRefsOwned } from "../tenancy";
import { assertChosenAccountsNotControl } from "../ledger/control-accounts";
import { DomainError } from "../errors";
import { partiesMatch } from "./credit-party";
import { storage } from "../storage";
import { createLogger } from "../config/logger";
import { ACCOUNT_CODES } from "../constants";
import { allocate, fromFils, mulRate, sumFils } from "../../shared/money";
import { csvCell } from "../../shared/csv";
import {
  postJournal,
  reverseBySource,
  transitionRow,
  withLedgerTx,
  type LedgerTx,
  type PostJournalLineInput,
} from "../ledger";
import { ledgerQueryable } from "../ledger/tx";
import { emitDomainEventInTx } from "../platform/event-outbox";
import { has, provide, resolve } from "../platform/service-registry";
import { registerJob, listJobs } from "../platform/job-registry";
import type { FxGetRate } from "./fx";
import { bankCurrencyOf, cashLegFor } from "./fx/bank-currency";
import { recordAudit } from "./audit.service";
import { defaultPaymentAccountId } from "./payment-accounts.service";
import { assertPeriodNotLocked } from "./period-lock.service";
import { documentCurrency, isForeignCurrency, loadBaseCurrency } from "../ledger";
import {
  BILL_PAYMENT_JE_SOURCE,
  PAYABLE_BILL_STATES,
  POSTED_BILL_STATES,
  VENDOR_ADVANCES_CODE,
  billMachine,
  billReference,
  computeBillTotals,
  currentBillApCreditFils,
  ensureAccountByCode,
  loadCompanyAccounts,
  filsOf,
  isForeign,
  isoDateOf,
  legacyBillEditError,
  BILL_JE_SOURCE,
  rateTextOf,
  requireApAccount,
  sumBillTotals,
  toBase,
  txRows,
  vendorBillsTable,
  type BillRow,
  type BillState,
} from "./bill-posting.service";
import { resolveVendor } from "./vendor.service";
import { assertNotOwnTrn } from "./bill-capture.service";
import { recostBillAssetsForDebitNote } from "./fixed-assets/index";
import { companyIsVatRegisteredOn } from "../tax/vat-registration";
import {
  afterBillPosted,
  lockDocumentProducts,
  planPurchaseReturnStock,
} from "./inventory/documents";
import { isStocked } from "./inventory/store";
import { clearApprovalDecisions } from "./approval-rules.service";
import {
  DEBIT_NOTE_VAT_FIX_SOURCE,
  planDebitNoteVat,
  type DebitNoteBillVat,
} from "./debit-note-vat";
import { debitNoteCreateSchema, inboundBillSchema } from "../../shared/validators/bills";
import { parseStrict } from "../http/strict-body";
import type {
  ApplyCreditInput,
  BillCreateInput,
  BillUpdateInput,
  DebitNoteCreateInput,
  InboundBillInput,
  InboundVendorCreditInput,
  PrepaymentCreateInput,
  RecurringBillCreateInput,
} from "../../shared/validators/bills";
import { accounts as accountsTable, type Account } from "../../shared/schema";
import { advanceRunDate } from "../../shared/recurrence-date";

const log = createLogger("bill-payment");

// ─── Helpers ────────────────────────────────────────────────────────────────

/**
 * Rate (document currency → company base currency) as a 6dp-safe string: "1" in the base
 * currency (W5-C), else given, else fx.getRate (tenant-scoped).
 */
export async function resolveDocRate(
  companyId: string,
  currency: string | null | undefined,
  dateIso: string,
  given?: string | null,
  tx?: LedgerTx
): Promise<string> {
  const base = await loadBaseCurrency(companyId, tx);
  const cur = documentCurrency(currency, base);
  if (cur === base) return "1";
  if (given) return given;
  const getRate = resolve<FxGetRate>("fx.getRate");
  const r = await getRate(companyId, cur, base, dateIso, { tx });
  return r.rateText;
}

/** Next number for a purchases document type (atomic upsert, R04-12: never COUNT(*)+1). */
export async function nextDocNumber(
  tx: LedgerTx,
  companyId: string,
  docType: string,
  seed?: () => Promise<number>
): Promise<number> {
  const existing = await txRows<{ next_value: number }>(
    tx,
    `SELECT next_value FROM purchase_doc_sequences WHERE company_id = $1 AND doc_type = $2`,
    [companyId, docType]
  );
  if (existing.length === 0 && seed) {
    const start = await seed();
    await txRows(
      tx,
      `INSERT INTO purchase_doc_sequences (company_id, doc_type, next_value) VALUES ($1, $2, $3)
       ON CONFLICT (company_id, doc_type) DO NOTHING`,
      [companyId, docType, Math.max(1, start)]
    );
  }
  const rows = await txRows<{ n: number }>(
    tx,
    `INSERT INTO purchase_doc_sequences (company_id, doc_type, next_value) VALUES ($1, $2, 2)
     ON CONFLICT (company_id, doc_type)
       DO UPDATE SET next_value = purchase_doc_sequences.next_value + 1
     RETURNING next_value - 1 AS n`,
    [companyId, docType]
  );
  return Number(rows[0].n);
}

const usable = (a: Account | undefined): a is Account =>
  !!a && a.isActive !== false && a.isArchived !== true;

const CASH_SUBTYPES = new Set(["cash", "bank"]);
const CASH_CODES = new Set(["1010", "1020", "1030"]);

/**
 * The cash/bank account a payment credits (R04-14): chosen, else the company's default payment
 * account (X5 / J1 D1: the primary bank account's GL, 1010 for cash), never a header account.
 */
export async function resolvePaymentAccount(
  companyId: string,
  paymentAccountId: string | null | undefined,
  method?: string | null,
  currency?: string | null,
  tx?: LedgerTx
): Promise<Account> {
  // Inside a caller's transaction the chart is read through it (one connection, no second pool).
  const accounts = tx
    ? await tx.select().from(accountsTable).where(eq(accountsTable.companyId, companyId))
    : await storage.getAccountsByCompanyId(companyId);
  if (paymentAccountId) {
    const a = accounts.find((x) => x.id === paymentAccountId);
    if (!a) throw new DomainError("ACCOUNT_NOT_FOUND", 404, { paymentAccountId });
    if (!usable(a)) throw new DomainError("ACCOUNT_INACTIVE", 409, { paymentAccountId });
    if (a.type !== "asset" || !(CASH_SUBTYPES.has(a.subType ?? "") || CASH_CODES.has(a.code))) {
      throw new DomainError(
        "PAYMENT_ACCOUNT_REQUIRED",
        400,
        { paymentAccountId },
        "Payment account must be a cash or bank account"
      );
    }
    if (accounts.some((x) => x.parentId === a.id && x.isArchived !== true)) {
      throw new DomainError(
        "ACCOUNT_IS_HEADER",
        422,
        { paymentAccountId, code: a.code },
        "This is a header account with sub-accounts. Choose the bank or cash account the money actually moved through."
      );
    }
    return a;
  }
  const defaultId = await defaultPaymentAccountId(companyId, { method, currency });
  const a = defaultId ? accounts.find((x) => x.id === defaultId) : undefined;
  if (!a)
    throw new DomainError("PAYMENT_ACCOUNT_REQUIRED", 422, undefined, "No bank account found");
  return a;
}

async function lockBill(tx: LedgerTx, billId: string, companyId?: string): Promise<BillRow> {
  const rows = await txRows<BillRow>(
    tx,
    `SELECT * FROM vendor_bills WHERE id = $1 AND ($2::uuid IS NULL OR company_id = $2) FOR UPDATE`,
    [billId, companyId ?? null]
  );
  if (!rows[0]) throw new DomainError("BILL_NOT_FOUND", 404, undefined, "Bill not found");
  return rows[0];
}

async function paidFils(tx: LedgerTx, billId: string): Promise<number> {
  const rows = await txRows<{ fils: string }>(
    tx,
    `SELECT COALESCE(SUM(ROUND(amount * 100)), 0)::bigint AS fils FROM bill_payments WHERE bill_id = $1`,
    [billId]
  );
  return Number(rows[0]?.fils ?? 0);
}

/** A/P base (fils) already settled by active payment-like rows (net of reversals). */
async function settledApBaseFils(tx: LedgerTx, bill: BillRow): Promise<number> {
  const rows = await txRows<{ amount: string; ap_amount_base: string | null }>(
    tx,
    `SELECT amount, ap_amount_base FROM bill_payments WHERE bill_id = $1`,
    [bill.id]
  );
  const base = await loadBaseCurrency(String(bill.company_id), tx);
  const rate = rateTextOf(bill, base);
  const foreign = isForeign(bill, base);
  return sumFils(
    rows.map((r) => {
      if (r.ap_amount_base !== null && r.ap_amount_base !== undefined)
        return filsOf(r.ap_amount_base);
      const f = filsOf(r.amount);
      return f < 0 ? -toBase(-f, rate, foreign) : toBase(f, rate, foreign);
    })
  );
}

/**
 * Move the bill to the status its settlements imply (approved / partial / paid) with one
 * conditional update, and set amount_paid from the payment rows.
 */
async function settleStatus(
  tx: LedgerTx,
  bill: BillRow
): Promise<{ status: BillState; paidFils: number }> {
  const paid = await paidFils(tx, bill.id);
  const total = filsOf(bill.total_amount);
  const target: BillState = paid <= 0 ? "approved" : paid >= total ? "paid" : "partial";
  const current = (bill.status ?? "approved") as BillState;
  const amountPaid = fromFils(Math.max(0, paid));
  if (current === target || (current === "overdue" && target === "approved")) {
    await txRows(tx, `UPDATE vendor_bills SET amount_paid = $1 WHERE id = $2 AND status = $3`, [
      amountPaid,
      bill.id,
      current,
    ]);
    return { status: current, paidFils: paid };
  }
  const row = await transitionRow(
    tx,
    vendorBillsTable,
    bill.id,
    current,
    target,
    { amountPaid, paidAt: target === "paid" ? new Date() : null },
    { machine: billMachine, where: eq(vendorBillsTable.companyId, bill.company_id) }
  );
  if (!row) throw new DomainError("BILL_STATE_CHANGED", 409, undefined, "The bill changed; retry");
  return { status: target, paidFils: paid };
}

// ─── Bills: create / edit ───────────────────────────────────────────────────

export interface BillWriteResult {
  bill: BillRow & Record<string, unknown>;
  lines: Array<Record<string, unknown>>;
  warnings: Array<{ code: string; message: string }>;
}

type BillFieldsInput = Omit<Partial<BillCreateInput>, "line_items"> &
  Pick<BillUpdateInput, "line_items">;

interface SavedBillLine {
  id: string;
  quantity: string | null;
  unit_price: string;
  amount: string | null;
  vat_amount: string;
  vat_rate: string | null;
  vat_supply_type: string;
  reverse_charge: boolean;
  account_id: string | null;
  product_id: string | null;
  purchase_order_line_id: string | null;
  cost_center_id: string | null;
}

interface PreparedBill {
  header: Record<string, unknown>;
  lines: Array<Record<string, unknown>> | null;
  warnings: Array<{ code: string; message: string }>;
}

/** Load and classify persisted lines before an edit performs any writes. */
export async function editableBillLines(
  bill: Pick<
    BillRow,
    | "id"
    | "company_id"
    | "bill_date"
    | "vat_amount"
    | "is_import"
    | "reverse_charge"
    | "import_vat_amount"
  >,
  tx: LedgerTx
) {
  const lines = await txRows<SavedBillLine>(
    tx,
    `SELECT id, quantity, unit_price, amount, vat_amount, vat_rate, vat_supply_type,
            reverse_charge, account_id, product_id, purchase_order_line_id, cost_center_id
       FROM bill_line_items WHERE bill_id = $1 ORDER BY created_at, id`,
    [bill.id]
  );
  if (
    isLegacyBill(
      filsOf(bill.vat_amount),
      lines.map((line) => ({ ...line, vatFils: filsOf(line.vat_amount) })),
      {
        isImport: bill.is_import,
        reverseCharge: bill.reverse_charge,
        declaredVatFils: filsOf(bill.import_vat_amount),
      }
    )
  ) {
    throw await legacyBillEditError(tx, bill.company_id, isoDateOf(bill.bill_date));
  }
  return lines;
}

/** Validate and value a bill before writing it. */
async function prepareBill(
  companyId: string,
  input: BillFieldsInput,
  existing: BillRow | null,
  {
    tx,
    allowStoredTemplateQuantity = false,
    savedLines = [],
  }: {
    tx?: LedgerTx;
    allowStoredTemplateQuantity?: boolean;
    savedLines?: SavedBillLine[];
  }
): Promise<PreparedBill> {
  const warnings: Array<{ code: string; message: string }> = [];
  const header: Record<string, unknown> = {};
  const get = <K extends keyof BillFieldsInput>(k: K, fallback: unknown) =>
    input[k] !== undefined ? input[k] : fallback;

  // Vendor master link (R04-16).
  let resolvedVendor: Awaited<ReturnType<typeof resolveVendor>> = null;
  if (
    input.vendor_id !== undefined ||
    input.vendor_name !== undefined ||
    input.vendor_trn !== undefined
  ) {
    const v = await resolveVendor(
      companyId,
      {
        vendor_id: input.vendor_id ?? null,
        vendor_name: input.vendor_name ?? (existing?.vendor_name || null),
        vendor_trn: input.vendor_trn ?? null,
      },
      tx
    );
    resolvedVendor = v;
    // T-351: a TRN with no matching vendor and no name would leave a party-less bill.
    if (v && !v.vendorId && !v.vendorName)
      throw new DomainError("VENDOR_REQUIRED", 422, undefined, "Vendor is required");
    if (v) {
      header.vendor_id = v.vendorId;
      header.vendor_name = v.vendorName;
      header.vendor_trn = v.vendorTrn;
    }
  }
  // T-351: a new bill needs a party, including when no vendor field was passed at all.
  if (!existing && !resolvedVendor?.vendorId && !resolvedVendor?.vendorName)
    throw new DomainError("VENDOR_REQUIRED", 422, undefined, "Vendor is required");
  const billDate =
    (get("bill_date", existing ? isoDateOf(existing.bill_date) : undefined) as string) ?? null;
  if (!billDate) throw new DomainError("BILL_DATE_REQUIRED", 400);
  if (input.bill_date !== undefined) header.bill_date = input.bill_date;
  for (const k of [
    "bill_number",
    "due_date",
    "category",
    "notes",
    "attachment_url",
    "place_of_supply",
    "customs_declaration_no",
  ] as const) {
    if (input[k] !== undefined) header[k] = input[k] ?? null;
  }
  if (input.designated_zone !== undefined) header.designated_zone = input.designated_zone;
  // A1 (M7, C6): customs value / duty (Box 6) and the input VAT attribution.
  for (const k of ["customs_value", "customs_duty_amount"] as const) {
    if (input[k] !== undefined) header[k] = input[k] === null ? null : fromFils(input[k]!);
  }
  if (input.input_vat_attribution !== undefined)
    header.input_vat_attribution = input.input_vat_attribution ?? null;
  if (input.recoverable_vat_percent !== undefined)
    header.recoverable_vat_percent = input.recoverable_vat_percent;

  const companyBase = await loadBaseCurrency(companyId, tx);
  const currency = documentCurrency(
    String(get("currency", existing?.currency ?? companyBase)),
    companyBase
  );
  const reverseCharge =
    get("reverse_charge", existing?.reverse_charge && !existing.is_import) === true;
  const isImport = get("is_import", existing?.is_import ?? false) === true;
  if (existing && !existing.is_import && isImport && input.import_vat_amount == null) {
    throw new DomainError("IMPORT_VAT_AMOUNT_REQUIRED", 400);
  }
  const billWide = isBillWideReverseCharge(reverseCharge, isImport);
  if (
    !existing ||
    (input.currency !== undefined && currency !== existing.currency) ||
    input.exchange_rate !== undefined
  ) {
    const given =
      input.exchange_rate ??
      (input.currency === undefined && existing && isForeign(existing, companyBase)
        ? String(existing.exchange_rate ?? "")
        : null);
    header.currency = currency;
    header.exchange_rate = await resolveDocRate(companyId, currency, billDate, given, tx);
  }
  if (input.reverse_charge !== undefined || input.is_import !== undefined || !existing) {
    header.reverse_charge = billWide;
  }
  if (input.is_import !== undefined || !existing) header.is_import = isImport;

  const wasBillWide = isBillWideReverseCharge(existing?.reverse_charge, existing?.is_import);
  const billWideChanged = wasBillWide !== billWide;
  const declaredImportVat =
    input.import_vat_amount === undefined
      ? filsOf(existing?.import_vat_amount)
      : (input.import_vat_amount ?? 0);
  const importVatFils = isImport ? declaredImportVat : 0;
  if (!existing || input.is_import === false || input.import_vat_amount !== undefined) {
    header.import_vat_amount = fromFils(importVatFils);
  }

  let lines: Array<Record<string, unknown>> | null = null;
  const recomputeNeeded =
    !!input.line_items ||
    billWideChanged ||
    (!!existing && isImport !== existing.is_import) ||
    input.import_vat_amount !== undefined ||
    input.withholding_amount !== undefined;
  if (recomputeNeeded) {
    const savedById = new Map(savedLines.map((line) => [line.id, line]));
    const usedLineIds = new Set<string>();
    const src = input.line_items?.map((l, i) => {
      const saved = l.id ? savedById.get(l.id) : undefined;
      if (l.id && !saved) throw new DomainError("BILL_LINE_NOT_FOUND", 404);
      if (l.id && usedLineIds.has(l.id)) throw new DomainError("DUPLICATE_BILL_LINE", 400);
      if (l.id) usedLineIds.add(l.id);
      const savedQuantity = Number(saved?.quantity ?? 1);
      const quantity = l.quantity ?? savedQuantity;
      if (
        (!saved || quantity !== savedQuantity) &&
        !(
          (allowStoredTemplateQuantity && quantity > 0 && quantity < 100_000_000) ||
          hasStoredBillQuantityPrecision(quantity)
        )
      ) {
        throw new DomainError("INVALID_BILL_QUANTITY", 400, { line: i });
      }
      const previousSupply = saved?.vat_supply_type ?? null;
      const supplyType = l.vat_supply_type ?? previousSupply;
      const previousRate = saved ? (Number(saved.vat_rate ?? 5) === 0 ? 0 : 5) : null;
      const vatRate = l.vat_rate ?? (supplyType === previousSupply ? previousRate : null);
      const accountId = l.account_id === undefined ? (saved?.account_id ?? null) : l.account_id;
      const savedUnitPrice = filsOf(saved?.unit_price);
      const amountFils = billLineAmount(
        quantity,
        l.unit_price,
        saved && {
          quantity: savedQuantity,
          unitPriceFils: savedUnitPrice,
          amountFils: filsOf(saved.amount),
        }
      );
      const unchangedVat =
        saved &&
        amountFils === filsOf(saved.amount) &&
        supplyType === previousSupply &&
        vatRate === previousRate;
      return {
        description: l.description,
        quantity,
        unitPriceFils: l.unit_price,
        amountFils,
        vatFils: unchangedVat ? filsOf(saved.vat_amount) : undefined,
        vatRate,
        supplyType,
        accountId,
        productId: l.product_id === undefined ? (saved?.product_id ?? null) : l.product_id,
        poLineId: l.purchase_order_line_id ?? null,
        costCenterId:
          l.cost_center_id === undefined ? (saved?.cost_center_id ?? null) : l.cost_center_id,
      };
    });
    if (src && input.line_items) {
      // A2 (C3): an edit keeps each line's purchase-order link so the bill still clears GRNI.
      await linkPurchaseOrderLines(companyId, existing, savedLines, input.line_items, src, tx);
    }
    if (src) {
      await assertCostCenters(
        companyId,
        src.map((l) => l.costCenterId),
        tx
      );
      const refsQueryable = tx
        ? {
            query: async (text: string, params: unknown[]) => ({
              rows: (await ledgerQueryable(tx).query(text, params)).rows.map((row) => ({
                id: String(row.id),
              })),
            }),
          }
        : pool;
      await assertRefsOwned(refsQueryable, companyId, {
        account: src.map((l) => l.accountId),
        product: src.map((l) => l.productId),
      });
      // C1 (RH1): a bill line's account is the expense / asset the user codes it to. A control
      // account (1040, 1050, 1070, 2010, 2020, 2036, ...) is refused here: stock goes through the
      // line's product, VAT through its VAT rate, the payable is the bill itself.
      await assertChosenAccountsNotControl(
        companyId,
        src.map((l, i) => ({ field: `line_items[${i}].account_id`, accountId: l.accountId })),
        { tx }
      );
    }
    const tax = {
      reverseCharge,
      isImport,
      importVatFils,
      withholdingFils:
        input.withholding_amount === undefined
          ? filsOf(existing?.withholding_amount)
          : (input.withholding_amount ?? 0),
    };
    const replacement = src ? computeBillTotals({ lines: src }).lines : null;
    const totals = sumBillTotals({
      ...tax,
      lines:
        replacement ??
        savedLines.map((l) => ({
          amountFils: filsOf(l.amount),
          vatFils: filsOf(l.vat_amount),
          reverseCharge: l.vat_supply_type === "reverse_charge",
        })),
    });
    header.subtotal = fromFils(totals.subtotalFils);
    header.vat_amount = fromFils(totals.vatFils);
    header.total_amount = fromFils(totals.totalFils);
    if (!existing || input.withholding_amount !== undefined) {
      header.withholding_amount = fromFils(totals.withholdingFils);
    }
    if (src && replacement) {
      lines = src.map((l, i) => ({
        description: l.description,
        quantity: String(replacement[i].quantity),
        unit_price: fromFils(l.unitPriceFils),
        vat_rate: replacement[i].vatRate,
        amount: fromFils(replacement[i].amountFils),
        vat_amount: fromFils(replacement[i].vatFils),
        vat_supply_type: replacement[i].supplyType,
        account_id: l.accountId,
        product_id: l.productId,
        purchase_order_line_id: l.poLineId,
        cost_center_id: l.costCenterId,
        reverse_charge: false,
      }));
    }
  }
  const trn = (header.vendor_trn ?? existing?.["vendor_trn" as keyof BillRow]) as
    | string
    | null
    | undefined;
  // WQ2 (4.7): one of our own sales invoices is never a purchase.
  await assertNotOwnTrn(companyId, trn, tx);
  if (!trn && !billWide) {
    warnings.push({
      code: "VENDOR_TRN_MISSING",
      message:
        "No vendor TRN recorded. This bill is treated as an ordinary domestic purchase (input VAT " +
        "recoverable in Box 9). If this supply is subject to the reverse charge (imports, designated " +
        "zones), set reverse_charge explicitly.",
    });
  }
  return { header, lines, warnings };
}

/**
 * A2 (C3): resolve each edited line's purchase-order line. A line that omits
 * `purchase_order_line_id` inherits the link of the stored line it replaces (by id, then by product
 * or position for older callers); `null` unlinks it. Explicit ids must be lines of
 * the bill's own purchase order (or, for a new bill, of a purchase order of the company) and
 * each PO line is invoiced by at most one line of the bill.
 */
async function linkPurchaseOrderLines(
  companyId: string,
  existing: BillRow | null,
  prev: SavedBillLine[],
  input: Array<{ id?: string; purchase_order_line_id?: string | null }>,
  src: Array<{ productId: string | null; poLineId: string | null }>,
  tx?: LedgerTx
): Promise<void> {
  const poId = existing
    ? ((existing as unknown as { purchase_order_id?: string | null }).purchase_order_id ?? null)
    : null;
  const used = new Set<string>();
  const matched = new Set(input.map((line) => line.id));
  const explicit = input
    .map((l) => l.purchase_order_line_id)
    .filter((v): v is string => typeof v === "string");
  explicit.forEach((id) => used.add(id));
  input.forEach((l, i) => {
    if (l.purchase_order_line_id !== undefined) return;
    const free = (r: { purchase_order_line_id: string | null }) =>
      !!r.purchase_order_line_id && !used.has(r.purchase_order_line_id);
    const available = (r: SavedBillLine) => !matched.has(r.id) && free(r);
    const pid = src[i].productId;
    const hit = l.id
      ? prev.find((r) => r.id === l.id && free(r) && r.product_id === pid)
      : ((pid ? prev.find((r) => available(r) && r.product_id === pid) : undefined) ??
        (prev[i] && available(prev[i]) && prev[i].product_id === pid ? prev[i] : undefined));
    if (hit?.purchase_order_line_id) {
      src[i].poLineId = hit.purchase_order_line_id;
      used.add(hit.purchase_order_line_id);
    }
  });
  const ids = src.map((l) => l.poLineId).filter((v): v is string => !!v);
  if (new Set(ids).size !== ids.length) {
    throw new DomainError(
      "PO_LINE_DUPLICATE",
      422,
      undefined,
      "Each purchase-order line can be invoiced by only one line of the bill"
    );
  }
  if (!explicit.length) return;
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT pol.id FROM purchase_order_lines pol
       JOIN purchase_orders po ON po.id = pol.purchase_order_id
      WHERE pol.id = ANY(string_to_array($1, ',')::uuid[]) AND po.company_id = $2
        AND ($3::uuid IS NULL OR po.id = $3)`,
    [explicit.join(","), companyId, poId]
  );
  const found = new Set(rows.map((r) => String(r.id)));
  const missing = explicit.find((id) => !found.has(id));
  if (missing) {
    throw new DomainError(
      "PO_LINE_NOT_FOUND",
      404,
      { purchaseOrderLineId: missing },
      "Purchase-order line not found on this bill's purchase order"
    );
  }
}

async function writeLines(tx: LedgerTx, billId: string, lines: Array<Record<string, unknown>>) {
  const oldLines = await txRows<{ id: string; description: string; account_id: string | null }>(
    tx,
    `SELECT id, description, account_id FROM bill_line_items WHERE bill_id = $1`,
    [billId]
  );
  await txRows(tx, `DELETE FROM bill_line_items WHERE bill_id = $1`, [billId]);
  const newLines: Array<{ id: string; description: string; account_id: string | null }> = [];
  for (const l of lines) {
    const ins = await txRows<{ id: string }>(
      tx,
      `INSERT INTO bill_line_items (bill_id, description, quantity, unit_price, vat_rate, amount, vat_amount,
          account_id, reverse_charge, vat_supply_type, product_id, purchase_order_line_id, cost_center_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING id`,
      [
        billId,
        l.description,
        l.quantity,
        l.unit_price,
        l.vat_rate,
        l.amount,
        l.vat_amount,
        l.account_id ?? null,
        l.reverse_charge === true,
        l.vat_supply_type,
        l.product_id ?? null,
        l.purchase_order_line_id ?? null,
        l.cost_center_id ?? null,
      ]
    );
    newLines.push({
      id: ins[0].id,
      description: String(l.description),
      account_id: (l.account_id as string | null | undefined) ?? null,
    });
  }
  // T-188: line ids are new on every revision; carry the fixed-asset links over to the
  // re-written lines. A line pairs with its predecessor only when (description, account) is
  // unique on both sides; anything else keeps the name fallback in syncBillAssets.
  const key = (l: { description: string; account_id: string | null }) =>
    `${l.account_id ?? ""}\u0000${l.description}`;
  const count = (arr: Array<{ description: string; account_id: string | null }>) => {
    const m = new Map<string, number>();
    for (const l of arr) m.set(key(l), (m.get(key(l)) ?? 0) + 1);
    return m;
  };
  const oldCount = count(oldLines);
  const newCount = count(newLines);
  for (const o of oldLines) {
    if (oldCount.get(key(o)) !== 1 || newCount.get(key(o)) !== 1) continue;
    const n = newLines.find((x) => key(x) === key(o))!;
    await txRows(
      tx,
      `UPDATE fixed_assets SET source_bill_line_id = $3
        WHERE source_bill_id = $1 AND source_bill_line_id = $2
          AND company_id = (SELECT company_id FROM vendor_bills WHERE id = $1)`,
      [billId, o.id, n.id]
    );
  }
}

/** R10-11: every bill line cost centre must exist in the company (404 otherwise). */
async function assertCostCenters(
  companyId: string,
  ids: Array<string | null>,
  tx?: LedgerTx
): Promise<void> {
  const wanted = [...new Set(ids.filter((v): v is string => !!v))];
  if (wanted.length === 0) return;
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT id FROM cost_centers WHERE company_id = $1 AND id = ANY($2::uuid[])`,
    [companyId, wanted]
  );
  const found = new Set(rows.map((r) => String(r.id)));
  const missing = wanted.filter((id) => !found.has(id));
  if (missing.length) {
    throw new DomainError(
      "COST_CENTER_NOT_FOUND",
      404,
      { costCenterId: missing[0] },
      "Cost centre not found"
    );
  }
}

const HEADER_COLUMNS = new Set([
  "vendor_id",
  "vendor_name",
  "vendor_trn",
  "bill_number",
  "bill_date",
  "due_date",
  "currency",
  "exchange_rate",
  "subtotal",
  "vat_amount",
  "total_amount",
  "category",
  "notes",
  "attachment_url",
  "reverse_charge",
  "place_of_supply",
  "is_import",
  "customs_declaration_no",
  "import_vat_amount",
  "designated_zone",
  "recoverable_vat_percent",
  "withholding_amount",
  "customs_value",
  "customs_duty_amount",
  "input_vat_attribution",
]);

async function updateHeader(
  tx: LedgerTx,
  billId: string,
  header: Record<string, unknown>,
  extra = ""
) {
  const keys = Object.keys(header).filter((k) => HEADER_COLUMNS.has(k));
  if (keys.length === 0 && !extra) return;
  const sets = keys.map((k, i) => `${k} = $${i + 2}`);
  if (extra) sets.push(extra);
  await txRows(tx, `UPDATE vendor_bills SET ${sets.join(", ")} WHERE id = $1`, [
    billId,
    ...keys.map((k) => header[k]),
  ]);
}

type CreateBillArgs = {
  companyId: string;
  actorId: string;
  input: BillCreateInput;
  status?: "draft" | "pending";
  origin?: string;
  originRef?: string | null;
  purchaseOrderId?: string | null;
  poLineIds?: Array<string | null>;
  tx?: LedgerTx;
  onCreated?: (tx: LedgerTx, bill: BillRow) => Promise<void>;
};

/** Resolve and validate bill inputs before the caller acquires a write transaction. */
async function prepareBillCreate(args: CreateBillArgs) {
  const { companyId, actorId, input } = args;
  await assertPeriodNotLocked(companyId, input.bill_date, args.tx);
  const prepared = await prepareBill(companyId, input, null, {
    tx: args.tx,
    allowStoredTemplateQuantity: args.origin === "recurring",
  });
  if (args.poLineIds && prepared.lines) {
    prepared.lines.forEach((l, i) => (l.purchase_order_line_id = args.poLineIds![i] ?? null));
  }
  const status = args.status ?? (input.save_as_draft ? "draft" : "pending");
  if (!prepared.header.due_date && prepared.header.vendor_id) {
    const v = await ledgerQueryable(args.tx).query(
      `SELECT payment_terms_days FROM vendors WHERE id = $1`,
      [prepared.header.vendor_id]
    );
    const days = Number(v.rows[0]?.payment_terms_days ?? 0);
    if (days > 0) {
      const d = new Date(`${input.bill_date}T00:00:00.000Z`);
      d.setUTCDate(d.getUTCDate() + days);
      prepared.header.due_date = d.toISOString().slice(0, 10);
    }
  }
  return async (tx: LedgerTx): Promise<BillWriteResult> => {
    const h = prepared.header;
    const rows = await txRows<BillRow & Record<string, unknown>>(
      tx,
      `INSERT INTO vendor_bills (company_id, vendor_id, vendor_name, vendor_trn, bill_number, bill_date, due_date,
          currency, exchange_rate, subtotal, vat_amount, total_amount, amount_paid, status, category, notes,
          attachment_url, reverse_charge, place_of_supply, is_import, customs_declaration_no, import_vat_amount,
          designated_zone, recoverable_vat_percent, withholding_amount, created_by, origin, origin_ref,
          purchase_order_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,'0.00',$13,$14,$15,$16,$17,$18,$19,$20,$21,$22,$23,$24,$25,$26,$27,$28)
       RETURNING *`,
      [
        companyId,
        h.vendor_id ?? null,
        h.vendor_name ?? input.vendor_name,
        h.vendor_trn ?? input.vendor_trn ?? null,
        input.bill_number ?? null,
        input.bill_date,
        h.due_date ?? null,
        h.currency,
        h.exchange_rate,
        h.subtotal,
        h.vat_amount,
        h.total_amount,
        status,
        input.category ?? null,
        input.notes ?? null,
        input.attachment_url ?? null,
        h.reverse_charge === true,
        input.place_of_supply ?? null,
        h.is_import === true,
        input.customs_declaration_no ?? null,
        h.import_vat_amount ?? "0.00",
        input.designated_zone === true,
        input.recoverable_vat_percent ?? 100,
        h.withholding_amount ?? "0.00",
        actorId,
        args.origin ?? "manual",
        args.originRef ?? null,
        args.purchaseOrderId ?? null,
      ]
    );
    let bill = rows[0];
    const a1Header = Object.fromEntries(
      (["customs_value", "customs_duty_amount", "input_vat_attribution"] as const)
        .filter((k) => h[k] !== undefined && h[k] !== null)
        .map((k) => [k, h[k]])
    );
    if (Object.keys(a1Header).length > 0) {
      await updateHeader(tx, bill.id, a1Header);
      bill = { ...bill, ...a1Header };
    }
    await lockPoForLines(
      tx,
      companyId,
      [],
      newPoLineIds(prepared.lines ?? []),
      args.purchaseOrderId
    );
    await writeLines(tx, bill.id, prepared.lines ?? []);
    const lines = await txRows(
      tx,
      `SELECT * FROM bill_line_items WHERE bill_id = $1 ORDER BY created_at`,
      [bill.id]
    );
    await args.onCreated?.(tx, bill);
    return { bill, lines, warnings: prepared.warnings };
  };
}

export async function createBill(args: CreateBillArgs): Promise<BillWriteResult> {
  const write = await prepareBillCreate(args);
  return withLedgerTx(async (tx) => {
    const out = await write(tx);
    // T-629: a bill created with PO-line links takes that quantity (refused when over-ordered).
    await recomputePoBilledForBill(tx, args.companyId, String(out.bill.id), {
      enforce: true,
      refuseCancelled: true,
    });
    return out;
  }, args.tx);
}

/** PO lines a bill's lines link to. */
async function billPoLineIds(tx: LedgerTx, billId: string): Promise<string[]> {
  const rows = await txRows<{ id: string }>(
    tx,
    `SELECT DISTINCT purchase_order_line_id AS id FROM bill_line_items
      WHERE bill_id = $1 AND purchase_order_line_id IS NOT NULL`,
    [billId]
  );
  return rows.map((r) => String(r.id));
}

/** PO line ids a prepared bill's lines link to (the lines writeLines will insert). */
function newPoLineIds(lines: Array<Record<string, unknown>>): string[] {
  return lines
    .map((l) => l.purchase_order_line_id)
    .filter((v): v is string => typeof v === "string" && v.length > 0);
}

/**
 * T-766: lock order is bill, then PO rows (id order), then their lines (id order). Cancel and
 * convert-to-bill take the PO row first but never wait on an existing bill row (cancel reads bills
 * without a lock, convert only inserts a new one), so the order is cycle free. Taking the PO rows
 * before writeLines inserts bill lines (an FK key-share on each PO line) keeps those inserts
 * behind cancel's lock instead of deadlocking with it. The lock set comes from the PO lines the
 * bill links (line level, a bill may link lines with no header PO). When newLineIds name a
 * cancelled PO the call is refused (PO_NOT_APPROVED) under the lock.
 */
async function lockPoForLines(
  tx: LedgerTx,
  companyId: string,
  lineIds: string[],
  newLineIds: string[],
  headerPoId?: string | null
): Promise<void> {
  const all = [...new Set([...lineIds, ...newLineIds])];
  if (all.length === 0 && !headerPoId) return;
  const pos = await txRows<{ id: string }>(
    tx,
    `SELECT DISTINCT po.id FROM purchase_orders po
       LEFT JOIN purchase_order_lines pol ON pol.purchase_order_id = po.id
      WHERE po.company_id = $2
        AND (pol.id = ANY(string_to_array($1, ',')::uuid[]) OR po.id = $3::uuid)`,
    [all.join(","), companyId, headerPoId ?? null]
  );
  const poIds = pos.map((r) => r.id).sort();
  if (poIds.length === 0) return;
  await txRows(
    tx,
    `SELECT id, status FROM purchase_orders
      WHERE id = ANY(string_to_array($1, ',')::uuid[]) AND company_id = $2
      ORDER BY id FOR UPDATE`,
    [poIds.join(","), companyId]
  );
  await txRows(
    tx,
    `SELECT id FROM purchase_order_lines
      WHERE purchase_order_id = ANY(string_to_array($1, ',')::uuid[]) ORDER BY id FOR UPDATE`,
    [poIds.join(",")]
  );
  if (newLineIds.length > 0) {
    const cancelled = await txRows<{ status: string }>(
      tx,
      `SELECT po.status FROM purchase_order_lines pol
         JOIN purchase_orders po ON po.id = pol.purchase_order_id
        WHERE pol.id = ANY(string_to_array($1, ',')::uuid[]) AND po.company_id = $2
          AND po.status = 'cancelled' LIMIT 1`,
      [newLineIds.join(","), companyId]
    );
    if (cancelled.length > 0) {
      throw new DomainError(
        "PO_NOT_APPROVED",
        409,
        { status: "cancelled" },
        "Only approved purchase orders can be billed"
      );
    }
  }
}

/**
 * T-629: purchase_order_lines.quantity_billed is recomputed, never kept by deltas: the sum of the
 * quantities of every bill line linked to the PO line whose bill is not rejected or void. Run after
 * the bill status or lines changed, in the same tx. PO lines are locked in id order first so
 * multi-line updates cannot deadlock. With `enforce`, a line pushed over its ordered quantity
 * throws 409 PO_OVER_BILLED (the tx rolls back); void, reject and delete run with enforce off.
 */
export async function recomputePoBilledQuantity(
  tx: LedgerTx,
  companyId: string,
  poLineIds: Array<string | null | undefined>,
  opts: { enforce: boolean; refuseCancelled?: boolean }
): Promise<void> {
  const ids = [...new Set(poLineIds.filter((v): v is string => !!v))].sort();
  if (ids.length === 0) return;
  await lockPoForLines(tx, companyId, ids, opts.refuseCancelled ? ids : []);
  await txRows(
    tx,
    `SELECT pol.id FROM purchase_order_lines pol
       JOIN purchase_orders po ON po.id = pol.purchase_order_id
      WHERE pol.id = ANY(string_to_array($1, ',')::uuid[]) AND po.company_id = $2
      ORDER BY pol.id FOR UPDATE OF pol`,
    [ids.join(","), companyId]
  );
  const rows = await txRows<{ id: string; quantity: string; quantity_billed: string }>(
    tx,
    `UPDATE purchase_order_lines pol
        SET quantity_billed = COALESCE((
          SELECT SUM(bli.quantity) FROM bill_line_items bli
            JOIN vendor_bills vb ON vb.id = bli.bill_id
           WHERE bli.purchase_order_line_id = pol.id AND vb.company_id = $2
             AND vb.status NOT IN ('rejected', 'void')), 0)
       FROM purchase_orders po
      WHERE po.id = pol.purchase_order_id AND po.company_id = $2 AND pol.id = ANY(string_to_array($1, ',')::uuid[])
      RETURNING pol.id, pol.quantity, pol.quantity_billed`,
    [ids.join(","), companyId]
  );
  if (!opts.enforce) return;
  const over = rows.filter((r) => Number(r.quantity_billed) > Number(r.quantity));
  if (over.length > 0) {
    throw new DomainError(
      "PO_OVER_BILLED",
      409,
      { lineId: over[0].id, lineIds: over.map((r) => r.id) },
      "Billed quantity exceeds the ordered quantity"
    );
  }
}

/** Recompute every PO line a bill links to (after its status changed). */
export async function recomputePoBilledForBill(
  tx: LedgerTx,
  companyId: string,
  billId: string,
  opts: { enforce: boolean; refuseCancelled?: boolean }
): Promise<void> {
  await recomputePoBilledQuantity(tx, companyId, await billPoLineIds(tx, billId), opts);
}

/** Delete a never-posted (or retention-expired void) bill and recompute its PO lines. */
export async function deleteBillReleasingPo(companyId: string, billId: string): Promise<void> {
  await withLedgerTx(async (tx) => {
    // lockBill selects * from vendor_bills, so approved_at is present at runtime; BillRow omits it.
    const bill = (await lockBill(tx, billId, companyId)) as BillRow & {
      approved_at?: Date | string | null;
    };
    const posted = await txRows(
      tx,
      `SELECT 1 FROM journal_entries WHERE company_id = $1 AND source = 'bill' AND source_id = $2
       UNION ALL SELECT 1 FROM bill_payments WHERE bill_id = $2 LIMIT 1`,
      [companyId, billId]
    );
    if ((posted.length > 0 || bill.approved_at) && String(bill.status) !== "void") {
      throw new DomainError(
        "BILL_POSTED",
        409,
        { status: bill.status },
        "This bill was posted to the ledger; void it instead of deleting it"
      );
    }
    const poLineIds = await billPoLineIds(tx, billId);
    await txRows(tx, `DELETE FROM vendor_bills WHERE id = $1 AND company_id = $2`, [
      billId,
      companyId,
    ]);
    await recomputePoBilledQuantity(tx, companyId, poLineIds, { enforce: false });
  });
}

/** Edit a bill that has no journal yet (draft / pending / rejected). */
export async function updateBillInPlace(args: {
  companyId: string;
  billId: string;
  input: BillUpdateInput;
}): Promise<BillWriteResult> {
  return withLedgerTx(async (tx) => {
    const existing = await lockBill(tx, args.billId, args.companyId);
    if (!["draft", "pending", "rejected"].includes(String(existing.status))) {
      throw new DomainError(
        "BILL_LOCKED",
        409,
        { status: existing.status },
        "Open this bill to review it. It is already posted and locked. Contact support if you need help making a correction."
      );
    }
    const savedLines = await editableBillLines(existing, tx);
    await assertPeriodNotLocked(args.companyId, existing.bill_date, tx);
    if (args.input.bill_date) await assertPeriodNotLocked(args.companyId, args.input.bill_date, tx);
    const prepared = await prepareBill(args.companyId, args.input, existing, { tx, savedLines });
    if (prepared.lines) {
      await lockPoForLines(
        tx,
        args.companyId,
        await billPoLineIds(tx, args.billId),
        newPoLineIds(prepared.lines)
      );
    }
    await updateHeader(tx, args.billId, prepared.header);
    if (prepared.lines) {
      const before = await billPoLineIds(tx, args.billId);
      await writeLines(tx, args.billId, prepared.lines);
      await recomputePoBilledQuantity(
        tx,
        args.companyId,
        [...before, ...(await billPoLineIds(tx, args.billId))],
        { enforce: true }
      );
    }
    // An edit changes what the approvers signed off: earlier partial step decisions no longer apply.
    await clearApprovalDecisions(tx, args.companyId, "bill", args.billId);
    const bill = (
      await txRows<BillRow & Record<string, unknown>>(
        tx,
        `SELECT * FROM vendor_bills WHERE id = $1`,
        [args.billId]
      )
    )[0];
    const lines = await txRows(
      tx,
      `SELECT * FROM bill_line_items WHERE bill_id = $1 ORDER BY created_at`,
      [args.billId]
    );
    return { bill, lines, warnings: prepared.warnings };
  });
}

export async function tagBillLines(
  companyId: string,
  billId: string,
  lineIds: string[],
  costCenterId: string | null
): Promise<number> {
  return withLedgerTx(async (tx) => {
    const bill = await lockBill(tx, billId, companyId);
    if (!["draft", "pending", "rejected"].includes(String(bill.status))) {
      throw new DomainError(
        "BILL_LOCKED",
        409,
        { status: bill.status },
        "Open this bill to review it. It is already posted and locked. Contact support if you need help making a correction."
      );
    }
    await editableBillLines(bill, tx);
    const { rows: lines } = await ledgerQueryable(tx).query(
      `UPDATE bill_line_items SET cost_center_id = $1
        WHERE bill_id = $2 AND id = ANY($3::uuid[]) RETURNING id`,
      [costCenterId, billId, lineIds]
    );
    if (lines.length !== lineIds.length) {
      throw new DomainError("BILL_LINE_NOT_FOUND", 404, { updated: lines.length });
    }
    return lines.length;
  });
}

/** Prepare totals and lines against the locked approved bill. */
export async function prepareBillRevision(
  companyId: string,
  existing: BillRow,
  input: BillUpdateInput,
  tx: LedgerTx
) {
  const savedLines = await editableBillLines(existing, tx);
  if (input.bill_date) await assertPeriodNotLocked(companyId, input.bill_date, tx);
  return prepareBill(companyId, input, existing, { tx, savedLines });
}

/** Apply a prepared revision inside `tx` (header + lines + revision bump). */
export async function applyBillRevision(tx: LedgerTx, billId: string, prepared: PreparedBill) {
  await updateHeader(tx, billId, prepared.header, "revision = revision + 1");
  if (prepared.lines) {
    // T-629: a revised (posted) bill still holds PO quantity; recompute old and new PO lines.
    const owner = await txRows<{ company_id: string }>(
      tx,
      `SELECT company_id FROM vendor_bills WHERE id = $1`,
      [billId]
    );
    const companyId = owner[0]?.company_id;
    if (companyId)
      await lockPoForLines(
        tx,
        companyId,
        await billPoLineIds(tx, billId),
        newPoLineIds(prepared.lines)
      );
    const before = await billPoLineIds(tx, billId);
    await writeLines(tx, billId, prepared.lines);
    if (companyId) {
      await recomputePoBilledQuantity(
        tx,
        companyId,
        [...before, ...(await billPoLineIds(tx, billId))],
        { enforce: true }
      );
    }
  }
  return (
    await txRows<BillRow & Record<string, unknown>>(
      tx,
      `SELECT * FROM vendor_bills WHERE id = $1`,
      [billId]
    )
  )[0];
}

// ─── Payments ───────────────────────────────────────────────────────────────

export interface RecordBillPaymentArgs {
  billId: string;
  companyId?: string;
  /** Bill-currency amount in integer fils (> 0). */
  amountFils: number;
  /** YYYY-MM-DD */
  date: string;
  paymentAccountId?: string | null;
  /** Payment-date rate (bill currency → AED); default fx.getRate at `date`. */
  exchangeRate?: string | null;
  /** A2 (C4): amount debited by the bank in its own currency (third-currency payments). */
  bankAmountFils?: number | null;
  /** A2 (C4): bank currency → base rate on `date` (third-currency payments). */
  bankExchangeRate?: string | null;
  /**
   * R6-01: optional request key (8-128 chars of letters, digits, . _ : -). The payment row id is
   * derived from (bill, key), so a repeat or a concurrent duplicate hits the same primary key
   * and journal idempotency key: one payment, one journal, and the repeat replays the result.
   */
  idempotencyKey?: string | null;
  method?: string | null;
  reference?: string | null;
  notes?: string | null;
  actorId: string;
  req?: Request;
  /**
   * T-625: run inside the caller's ledger transaction (reverse + re-record in one unit). Reads
   * see the caller's uncommitted rows; the audit row is written after the caller commits.
   */
  tx?: LedgerTx;
}

export interface RecordBillPaymentResult {
  /** R6-01: true when an earlier request with the same Idempotency-Key already recorded this payment. */
  idempotentReplay?: boolean;
  payment: Record<string, unknown>;
  billStatus: BillState;
  amountPaid: number;
  remaining: number;
  journalEntryId: string;
  fxDifference: number;
}

/** R6-01: stable payment id for (bill, request key): the primary key is the dedupe guard. */
export function billPaymentIdForKey(billId: string, key: string): string {
  const h = createHash("sha256").update(`bill-payment:${billId}:${key}`).digest("hex");
  const variant = ((parseInt(h.slice(16, 18), 16) & 0x3f) | 0x80).toString(16).padStart(2, "0");
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(18, 20)}-${h.slice(20, 32)}`;
}

/** The result of an earlier keyed request, or null when none exists. A different request is a 409. */
async function keyedBillPaymentReplay(
  tx: LedgerTx,
  bill: BillRow,
  paymentId: string,
  amountFils: number
): Promise<RecordBillPaymentResult | null> {
  const rows = await txRows<
    Record<string, unknown> & { id: string; amount: string; status: string }
  >(tx, `SELECT * FROM bill_payments WHERE id = $1 AND bill_id = $2`, [paymentId, bill.id]);
  const payment = rows[0];
  if (!payment) return null;
  if (filsOf(payment.amount) !== amountFils) {
    throw new DomainError(
      "IDEMPOTENCY_KEY_REUSED",
      409,
      undefined,
      "This Idempotency-Key was already used for a different payment."
    );
  }
  if (payment.status !== "active") {
    throw new DomainError(
      "IDEMPOTENCY_KEY_VOIDED",
      409,
      undefined,
      "The payment recorded with this Idempotency-Key was voided. Use a new key to record it again."
    );
  }
  const je = await txRows<{ id: string }>(
    tx,
    `SELECT id FROM journal_entries WHERE company_id = $1 AND source = $2 AND source_id = $3 LIMIT 1`,
    [bill.company_id, BILL_PAYMENT_JE_SOURCE, paymentId]
  );
  const paid = await paidFils(tx, bill.id);
  return {
    payment,
    billStatus: String(bill.status) as BillState,
    amountPaid: Number(fromFils(paid)),
    remaining: Number(fromFils(filsOf(bill.total_amount) - paid)),
    journalEntryId: je[0]?.id ?? "",
    fxDifference: Number(payment.fx_difference ?? 0),
    idempotentReplay: true,
  };
}

async function fxAccounts(companyId: string, tx?: LedgerTx) {
  return {
    gain: await ensureAccountByCode(companyId, ACCOUNT_CODES.FX_GAIN, tx),
    loss: await ensureAccountByCode(companyId, ACCOUNT_CODES.FX_LOSS, tx),
  };
}

/**
 * Record a payment against an approved / partially paid bill (R04-01, R04-13, R04-14, R14-05).
 * One transaction: lock the bill, exact remaining check, payment row, kernel journal
 * (Dr A/P at the bill rate, Cr bank at the payment-date rate, realised FX difference to 4090 /
 * 5140), status update. Any failure rolls everything back.
 */
export async function recordBillPayment(
  args: RecordBillPaymentArgs
): Promise<RecordBillPaymentResult> {
  const preSql = `SELECT * FROM vendor_bills WHERE id = $1 AND ($2::uuid IS NULL OR company_id = $2)`;
  const preParams = [args.billId, args.companyId ?? null];
  const billPre = (
    args.tx
      ? (await txRows<BillRow>(args.tx, preSql, preParams))[0]
      : (await pool.query(preSql, preParams)).rows[0]
  ) as BillRow | undefined;
  if (!billPre) throw new DomainError("BILL_NOT_FOUND", 404, undefined, "Bill not found");
  const companyId = billPre.company_id;
  const keyedPaymentId = args.idempotencyKey
    ? billPaymentIdForKey(billPre.id, args.idempotencyKey)
    : null;
  if (keyedPaymentId) {
    // A repeat replays before the state check (the first request may have settled the bill).
    const early = args.tx
      ? await keyedBillPaymentReplay(args.tx, billPre, keyedPaymentId, args.amountFils)
      : await withLedgerTx((tx) =>
          keyedBillPaymentReplay(tx, billPre, keyedPaymentId, args.amountFils)
        );
    if (early) return early;
  }
  if (!PAYABLE_BILL_STATES.includes(String(billPre.status) as BillState)) {
    throw new DomainError(
      "BILL_NOT_PAYABLE",
      409,
      { status: billPre.status },
      "Only approved or partially paid bills can be paid"
    );
  }
  if (!Number.isSafeInteger(args.amountFils) || args.amountFils <= 0) {
    throw new DomainError(
      "INVALID_AMOUNT",
      400,
      undefined,
      "Payment amount must be greater than zero"
    );
  }
  const cash = await resolvePaymentAccount(
    companyId,
    args.paymentAccountId,
    args.method,
    billPre.currency,
    args.tx
  );
  const ap = await requireApAccount(companyId, args.tx);
  const companyBase = await loadBaseCurrency(companyId, args.tx);
  const foreign = isForeign(billPre, companyBase);
  const billRate = rateTextOf(billPre, companyBase);
  const payRate = foreign
    ? await resolveDocRate(
        companyId,
        billPre.currency,
        args.date,
        args.exchangeRate ?? null,
        args.tx
      )
    : "1";
  const currency = documentCurrency(billPre.currency, companyBase);
  // A2 (C4, IAS 21): the cash line is measured in the bank account's own currency.
  const bankCurrency =
    (await bankCurrencyOf(companyId, cash.id, ledgerQueryable(args.tx))) ?? companyBase;
  const leg = await cashLegFor({
    companyId,
    base: companyBase,
    bankCurrency,
    docCurrency: currency,
    docAmountFils: args.amountFils,
    docRate: payRate,
    date: args.date,
    bankAmountFils: args.bankAmountFils ?? null,
    bankRate: args.bankExchangeRate ?? null,
    tx: args.tx,
  });
  const fx = foreign || bankCurrency !== companyBase ? await fxAccounts(companyId, args.tx) : null;

  let paidEvent = false;
  let replayed = false;
  const result = await withLedgerTx(async (tx) => {
    const bill = await lockBill(tx, args.billId, companyId);
    if (keyedPaymentId) {
      // Authoritative check under the bill lock: a concurrent duplicate waited here.
      const raced = await keyedBillPaymentReplay(tx, bill, keyedPaymentId, args.amountFils);
      if (raced) {
        replayed = true;
        return raced;
      }
    }
    if (!PAYABLE_BILL_STATES.includes(String(bill.status) as BillState)) {
      throw new DomainError("BILL_NOT_PAYABLE", 409, { status: bill.status });
    }
    const total = filsOf(bill.total_amount);
    const paid = await paidFils(tx, bill.id);
    const remaining = total - paid;
    if (args.amountFils > remaining) {
      throw new DomainError(
        "OVERPAYMENT",
        400,
        { amount: fromFils(args.amountFils), remaining: fromFils(remaining) },
        `Payment amount (${fromFils(args.amountFils)}) exceeds remaining balance (${fromFils(remaining)})`
      );
    }
    let apBase: number;
    if (args.amountFils === remaining) {
      const apCredit = await currentBillApCreditFils(tx, companyId, bill.id);
      apBase = apCredit - (await settledApBaseFils(tx, bill));
    } else {
      apBase = toBase(args.amountFils, billRate, foreign);
    }
    const cashBase = leg.cashBaseFils;
    const fxDiff = cashBase - apBase; // > 0 loss, < 0 gain
    const inserted = await txRows<Record<string, unknown> & { id: string }>(
      tx,
      `INSERT INTO bill_payments (id, bill_id, payment_date, amount, payment_method, reference, notes, kind, status,
          payment_account_id, exchange_rate, ap_amount_base, cash_amount_base, fx_difference, created_by)
       VALUES (COALESCE($13::uuid, gen_random_uuid()),$1,$2,$3,$4,$5,$6,'payment','active',$7,$8,$9,$10,$11,$12) RETURNING *`,
      [
        bill.id,
        args.date,
        fromFils(args.amountFils),
        args.method || "bank_transfer",
        args.reference ?? null,
        args.notes ?? null,
        cash.id,
        payRate,
        fromFils(apBase),
        fromFils(cashBase),
        fromFils(fxDiff),
        args.actorId,
        keyedPaymentId,
      ]
    );
    const payment = inserted[0];
    const billRef = billReference(bill);
    const lines: PostJournalLineInput[] = [
      {
        accountId: ap.id,
        debitFils: apBase,
        controlLeg: "payables",
        ...journalLine("billSettleAp", { ref: billRef, party: bill.vendor_name }, 255),
        ...(foreign
          ? {
              foreignCurrency: currency,
              foreignDebit: fromFils(args.amountFils),
              exchangeRate: billRate,
            }
          : {}),
      },
      {
        accountId: cash.id,
        creditFils: cashBase,
        ...journalLine("billPaymentTo", { party: bill.vendor_name, ref: billRef }, 255),
        ...(leg.tag
          ? {
              foreignCurrency: leg.tag.foreignCurrency,
              foreignCredit: leg.tag.amount,
              exchangeRate: leg.tag.exchangeRate,
            }
          : {}),
      },
    ];
    if (fxDiff > 0 && fx) {
      lines.push({
        accountId: fx.loss.id,
        debitFils: fxDiff,
        ...journalLine("billFxLoss", { ref: billRef }),
      });
    } else if (fxDiff < 0 && fx) {
      lines.push({
        accountId: fx.gain.id,
        creditFils: -fxDiff,
        ...journalLine("billFxGain", { ref: billRef }),
      });
    }
    const { entry } = await postJournal(
      {
        companyId,
        date: args.date,
        ...journalMemo("billPayment", { ref: billRef, party: bill.vendor_name }),
        status: "posted",
        source: BILL_PAYMENT_JE_SOURCE,
        sourceId: String(payment.id),
        idempotencyKey: `bill_payment:${payment.id}`,
        reference: args.reference ?? null,
        allowFutureDate: true,
        lines,
      },
      { actorId: args.actorId, tx }
    );
    const settled = await settleStatus(tx, bill);
    paidEvent = settled.status === "paid";
    // F8: durable event, written in this transaction (rolls back with the payment).
    if (paidEvent) {
      await emitDomainEventInTx(tx, "bill.paid", {
        companyId,
        entityId: bill.id,
        actorUserId: args.actorId,
        amountFils: args.amountFils,
      });
    }
    return {
      payment,
      billStatus: settled.status,
      amountPaid: Number(fromFils(settled.paidFils)),
      remaining: Number(fromFils(total - settled.paidFils)),
      journalEntryId: entry.id,
      fxDifference: Number(fromFils(fxDiff)),
    };
  }, args.tx);
  if (replayed) return result;
  // Inside a caller's transaction the audit row is written in it (savepoint) and rolls back with it.
  await recordAudit({
    userId: args.actorId,
    companyId,
    action: "bill.payment",
    entityType: "vendor_bill",
    entityId: args.billId,
    after: {
      paymentId: result.payment.id,
      amount: fromFils(args.amountFils),
      status: result.billStatus,
      journalEntryId: result.journalEntryId,
      fxDifference: result.fxDifference,
    },
    req: args.req,
    ...(args.tx ? { tx: args.tx } : {}),
  });
  log.info({ billId: args.billId, paymentId: result.payment.id }, "Bill payment recorded");
  return result;
}

/**
 * Void a payment / prepayment application / credit application: reverse its journal through the
 * kernel, keep the original row (status voided) and add an equal negative "reversal" row so every
 * SUM(amount) reader nets it out; restore the bill status.
 */
export async function voidBillPayment(args: {
  billId: string;
  paymentId: string;
  companyId: string;
  actorId: string;
  reason?: string | null;
  req?: Request;
  /** Run inside the caller's ledger transaction (bank unmatch / compensation). */
  tx?: LedgerTx;
  /**
   * T-437: only the bank-reconciliation unmatch / compensation seam sets this; every other caller
   * is refused (409 PAYMENT_BANK_MATCHED) while the payment is matched to a bank statement line.
   */
  allowBankMatched?: boolean;
}): Promise<{ billStatus: BillState; amountPaid: number }> {
  // F2: the audit row is written inside the transaction (savepoint), so a caller's
  // rollback (bank unmatch / compensation, in any transaction) leaves no audit of a void
  // that never happened.
  return withLedgerTx(async (tx) => {
    const bill = await lockBill(tx, args.billId, args.companyId);
    const rows = await txRows<Record<string, string | null>>(
      tx,
      `SELECT * FROM bill_payments WHERE id = $1 AND bill_id = $2 FOR UPDATE`,
      [args.paymentId, bill.id]
    );
    const p = rows[0];
    if (!p) throw new DomainError("PAYMENT_NOT_FOUND", 404);
    if (p.kind === "reversal") throw new DomainError("PAYMENT_IS_REVERSAL", 409);
    if (p.status !== "active") throw new DomainError("PAYMENT_ALREADY_VOIDED", 409);
    if (!args.allowBankMatched) {
      // T-713: lock the payment's journal entry before the claims query so a concurrent journal
      // match (which locks the same entry) cannot commit between this check and the reversal.
      await txRows(
        tx,
        `SELECT id FROM journal_entries
          WHERE company_id = $1 AND source = $3 AND source_id = $2 ORDER BY id FOR UPDATE`,
        [args.companyId, args.paymentId, BILL_PAYMENT_JE_SOURCE]
      );
      // T-437: a payment matched to a bank line is released only by unmatching that line, else the
      // reconciled line is stranded on a voided payment and the later unmatch fails with 409.
      const claims = await txRows<{ id: string }>(
        tx,
        `SELECT m.id FROM bank_transaction_matches m
          WHERE m.company_id = $1 AND m.status IN ('active', 'pending')
            AND (m.payment_id = $2
                 OR m.journal_entry_id IN (
                      SELECT je.id FROM journal_entries je
                       WHERE je.company_id = $1 AND je.source = $3 AND je.source_id = $2))
          LIMIT 1`,
        [args.companyId, args.paymentId, BILL_PAYMENT_JE_SOURCE]
      );
      if (claims.length > 0) {
        throw new DomainError(
          "PAYMENT_BANK_MATCHED",
          409,
          undefined,
          "This payment is matched to a bank statement line. Unmatch the line first."
        );
      }
    }
    // Lock order on every path: bill -> bill_payments row -> source document (prepayment / debit
    // note) -> journal-number advisory lock (taken inside reverseBySource / postJournal). The
    // apply paths lock bill -> source doc -> postJournal, so the source doc must be locked before
    // the ledger call here or two bills sharing one prepayment can deadlock.
    if ((p.kind === "prepayment" || p.kind === "vendor_credit") && p.source_document_id) {
      await txRows(
        tx,
        `SELECT id FROM ${p.kind === "prepayment" ? "vendor_prepayments" : "vendor_debit_notes"}
          WHERE id = $1 AND company_id = $2 FOR UPDATE`,
        [p.source_document_id, args.companyId]
      );
    }
    const reversed = await reverseBySource(
      args.companyId,
      p.kind === "vendor_credit" ? "bill_credit_fx" : BILL_PAYMENT_JE_SOURCE,
      args.paymentId,
      {
        reason: args.reason ?? "Payment voided",
        source: "bill_payment_void",
        sourceId: args.paymentId,
      },
      { actorId: args.actorId, tx }
    );
    // T-112: the settlement row carries the date the kernel gave the GL reversal (the payment's own
    // date when its period is open, today when locked), so as-of aging ties to GL 2010. With
    // several reversed entries the latest date wins; none (no journal) falls back to today.
    const reversalDate = reversed.reduce<Date | null>((latest, r) => {
      const d = new Date(r.reversal.date);
      return latest === null || d > latest ? d : latest;
    }, null);
    await txRows(
      tx,
      `INSERT INTO bill_payments (bill_id, payment_date, amount, payment_method, reference, notes, kind, status,
          payment_account_id, exchange_rate, ap_amount_base, cash_amount_base, fx_difference, reverses_payment_id,
          source_document_id, created_by)
       VALUES ($1, COALESCE($14::timestamp, now()), $2, $3, $4, $5, 'reversal', 'active', $6, $7, $8, $9, $10, $11, $12, $13)`,
      [
        bill.id,
        fromFils(-filsOf(p.amount)),
        p.payment_method,
        p.reference,
        args.reason ?? "Payment voided",
        p.payment_account_id,
        p.exchange_rate,
        p.ap_amount_base === null ? null : fromFils(-filsOf(p.ap_amount_base)),
        p.cash_amount_base === null ? null : fromFils(-filsOf(p.cash_amount_base)),
        fromFils(-filsOf(p.fx_difference)),
        args.paymentId,
        p.source_document_id,
        args.actorId,
        reversalDate ? reversalDate.toISOString() : null,
      ]
    );
    await txRows(
      tx,
      `UPDATE bill_payments SET status = 'voided', voided_at = now(), voided_by = $2 WHERE id = $1`,
      [args.paymentId, args.actorId]
    );
    if (p.kind === "prepayment" && p.source_document_id) {
      await txRows(
        tx,
        `UPDATE vendor_prepayments SET amount_applied = amount_applied - $2, status = 'open' WHERE id = $1`,
        [p.source_document_id, p.amount]
      );
    }
    if (p.kind === "vendor_credit" && p.source_document_id) {
      await txRows(
        tx,
        `UPDATE vendor_debit_notes SET amount_applied = amount_applied - $2, status = 'open' WHERE id = $1`,
        [p.source_document_id, p.amount]
      );
    }
    const settled = await settleStatus(tx, bill);
    const result = { billStatus: settled.status, amountPaid: Number(fromFils(settled.paidFils)) };
    await recordAudit({
      userId: args.actorId,
      companyId: args.companyId,
      action: "bill.payment.void",
      entityType: "vendor_bill",
      entityId: args.billId,
      after: { paymentId: args.paymentId, ...result, reason: args.reason ?? null },
      req: args.req,
      tx,
    });
    return result;
  }, args.tx);
}

// ─── Vendor prepayments / advances ─────────────────────────────────────────

export async function createPrepayment(args: {
  companyId: string;
  actorId: string;
  input: PrepaymentCreateInput;
  req?: Request;
}) {
  const { companyId, input } = args;
  const vendor = await resolveVendor(companyId, {
    vendor_id: input.vendor_id ?? null,
    vendor_name: input.vendor_name ?? null,
  });
  if (!vendor?.vendorName)
    throw new DomainError("VENDOR_REQUIRED", 422, undefined, "Vendor is required");
  const companyBase = await loadBaseCurrency(companyId);
  const currency = documentCurrency(input.currency, companyBase);
  const foreign = isForeignCurrency(currency, companyBase);
  const rate = await resolveDocRate(
    companyId,
    currency,
    input.payment_date,
    input.exchange_rate ?? null
  );
  const cash = await resolvePaymentAccount(companyId, input.payment_account_id);
  const advances = await ensureAccountByCode(companyId, VENDOR_ADVANCES_CODE);
  const baseFils = toBase(input.amount, rate, foreign);
  // A2 (C4): the bank line carries the bank account's own currency (cross-converted if needed).
  const leg = await cashLegFor({
    companyId,
    base: companyBase,
    bankCurrency: await bankCurrencyOf(companyId, cash.id),
    docCurrency: currency,
    docAmountFils: input.amount,
    docRate: rate,
    date: input.payment_date,
  });
  return withLedgerTx(async (tx) => {
    const rows = await txRows<Record<string, unknown> & { id: string }>(
      tx,
      `INSERT INTO vendor_prepayments (company_id, vendor_id, vendor_name, payment_date, currency, exchange_rate,
          amount, payment_account_id, reference, created_by)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *`,
      [
        companyId,
        vendor.vendorId,
        vendor.vendorName,
        input.payment_date,
        currency,
        rate,
        fromFils(input.amount),
        cash.id,
        input.reference ?? null,
        args.actorId,
      ]
    );
    const pre = rows[0];
    const fxPart = foreign ? { foreignCurrency: currency, exchangeRate: rate } : {};
    const { entry } = await postJournal(
      {
        companyId,
        date: input.payment_date,
        ...journalMemo("advanceToVendor", { party: vendor.vendorName }),
        status: "posted",
        source: "vendor_prepayment",
        sourceId: pre.id,
        idempotencyKey: `vendor_prepayment:${pre.id}`,
        reference: input.reference ?? null,
        allowFutureDate: true,
        lines: [
          {
            accountId: advances.id,
            debitFils: baseFils,
            ...journalLine("vendorAdvance", { party: vendor.vendorName }),
            ...(foreign ? { ...fxPart, foreignDebit: fromFils(input.amount) } : {}),
          },
          {
            accountId: cash.id,
            creditFils: baseFils,
            ...journalLine("vendorAdvancePaid", { party: vendor.vendorName }),
            ...(leg.tag
              ? {
                  foreignCurrency: leg.tag.foreignCurrency,
                  foreignCredit: leg.tag.amount,
                  exchangeRate: leg.tag.exchangeRate,
                }
              : {}),
          },
        ],
      },
      { actorId: args.actorId, tx }
    );
    return { prepayment: pre, journalEntryId: entry.id };
  });
}

/** Apply an open vendor prepayment to an approved bill (Dr A/P / Cr Advances to Suppliers). */
export async function applyPrepayment(args: {
  companyId: string;
  prepaymentId: string;
  actorId: string;
  input: ApplyCreditInput;
}) {
  const { companyId, input } = args;
  const ap = await requireApAccount(companyId);
  const advances = await ensureAccountByCode(companyId, VENDOR_ADVANCES_CODE);
  const date = input.date ?? todayDubai();
  return withLedgerTx(async (tx) => {
    // T-350: lock the bill first, then the prepayment: the same order voidBillPayment uses
    // (bill, then payment/credit), so a concurrent apply and void cannot deadlock.
    const bill = await lockBill(tx, input.bill_id, companyId);
    const preRows = await txRows<Record<string, string>>(
      tx,
      `SELECT * FROM vendor_prepayments WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [args.prepaymentId, companyId]
    );
    const pre = preRows[0];
    if (!pre) throw new DomainError("PREPAYMENT_NOT_FOUND", 404);
    if (!PAYABLE_BILL_STATES.includes(String(bill.status) as BillState)) {
      throw new DomainError("BILL_NOT_PAYABLE", 409, { status: bill.status });
    }
    const companyBase = await loadBaseCurrency(companyId, tx);
    if (documentCurrency(bill.currency, companyBase) !== pre.currency) {
      throw new DomainError(
        "CURRENCY_MISMATCH",
        409,
        undefined,
        "Prepayment and bill currencies differ"
      );
    }
    // T-341: a prepayment settles only the same vendor's bill (checked before any write).
    if (
      !partiesMatch(
        { id: pre.vendor_id, name: pre.vendor_name },
        { id: bill.vendor_id, name: bill.vendor_name }
      )
    ) {
      throw new DomainError(
        "CREDIT_PARTY_MISMATCH",
        409,
        undefined,
        "This prepayment belongs to a different vendor than the bill."
      );
    }
    const available = filsOf(pre.amount) - filsOf(pre.amount_applied);
    const remaining = filsOf(bill.total_amount) - (await paidFils(tx, bill.id));
    if (input.amount > available)
      throw new DomainError("PREPAYMENT_INSUFFICIENT", 400, { available: fromFils(available) });
    if (input.amount > remaining)
      throw new DomainError("OVERPAYMENT", 400, { remaining: fromFils(remaining) });
    const foreign = isForeign(bill, companyBase);
    const apBase =
      input.amount === remaining
        ? (await currentBillApCreditFils(tx, companyId, bill.id)) -
          (await settledApBaseFils(tx, bill))
        : toBase(input.amount, rateTextOf(bill, companyBase), foreign);
    const advBase = toBase(input.amount, pre.exchange_rate, foreign);
    const fxDiff = advBase - apBase;
    const ins = await txRows<{ id: string }>(
      tx,
      `INSERT INTO bill_payments (bill_id, payment_date, amount, payment_method, reference, kind, status,
          exchange_rate, ap_amount_base, cash_amount_base, fx_difference, source_document_id, created_by)
       VALUES ($1,$2,$3,'other',$4,'prepayment','active',$5,$6,$7,$8,$9,$10) RETURNING id`,
      [
        bill.id,
        date,
        fromFils(input.amount),
        pre.reference,
        pre.exchange_rate,
        fromFils(apBase),
        fromFils(advBase),
        fromFils(fxDiff),
        pre.id,
        args.actorId,
      ]
    );
    const lines: PostJournalLineInput[] = [
      {
        accountId: ap.id,
        debitFils: apBase,
        controlLeg: "payables",
        ...journalLine("prepaymentAppliedLine", { party: bill.vendor_name }),
      },
      {
        accountId: advances.id,
        creditFils: advBase,
        ...journalLine("prepaymentAppliedLine", { party: bill.vendor_name }),
      },
    ];
    // Resolve the FX accounts only when there is a difference to book: an archived 4090/5140
    // must not block an AED-only application. Read through the tx (never the pool).
    if (fxDiff !== 0) {
      const fx = await fxAccounts(companyId, tx);
      lines.push(
        fxDiff > 0
          ? { accountId: fx.loss.id, debitFils: fxDiff, ...journalLine("realisedFxLoss") }
          : { accountId: fx.gain.id, creditFils: -fxDiff, ...journalLine("realisedFxGain") }
      );
    }
    await postJournal(
      {
        companyId,
        date,
        ...journalMemo("prepaymentApplied", { ref: bill.bill_number ?? bill.id.slice(0, 8) }),
        status: "posted",
        source: BILL_PAYMENT_JE_SOURCE,
        sourceId: ins[0].id,
        idempotencyKey: `bill_payment:${ins[0].id}`,
        allowFutureDate: true,
        lines,
      },
      { actorId: args.actorId, tx }
    );
    const newApplied = filsOf(pre.amount_applied) + input.amount;
    await txRows(
      tx,
      `UPDATE vendor_prepayments SET amount_applied = $2, status = $3 WHERE id = $1`,
      [pre.id, fromFils(newApplied), newApplied >= filsOf(pre.amount) ? "applied" : "open"]
    );
    const settled = await settleStatus(tx, bill);
    return {
      applicationId: ins[0].id,
      billStatus: settled.status,
      amountPaid: Number(fromFils(settled.paidFils)),
    };
  });
}

// ─── Debit notes / vendor credits ───────────────────────────────────────────

/** T-745: a note's VAT above the bill's remaining VAT by at most this is rounding, capped quietly. */
const VAT_CAP_ROUNDING_FILS = 5;

/**
 * T-1073: a stock line on a linked note returns at most what the bill billed of that product less
 * what earlier live notes on the bill already returned (voided notes free their quantity). Runs
 * under the bill's row lock, so two concurrent notes cannot both pass it.
 */
async function assertReturnWithinBilled(
  tx: LedgerTx,
  companyId: string,
  billId: string,
  lines: ReadonlyArray<{ product_id?: string | null; quantity?: number }>
): Promise<void> {
  const wanted = new Map<string, number>();
  for (const l of lines) {
    if (!l.product_id) continue;
    wanted.set(l.product_id, (wanted.get(l.product_id) ?? 0) + Math.abs(Number(l.quantity ?? 1)));
  }
  for (const [productId, qty] of wanted) {
    // Only stock items are returned in whole units; a service line's quantity (0.5 hours) is not capped.
    const prod = await txRows<{ product_type: string; track_inventory: boolean | null }>(
      tx,
      `SELECT product_type, track_inventory FROM products WHERE id = $1 AND company_id = $2`,
      [productId, companyId]
    );
    if (
      !prod[0] ||
      !isStocked({
        product_type: prod[0].product_type,
        track_inventory: prod[0].track_inventory !== false,
      })
    )
      continue;
    const r = await txRows<{ billed: string; returned: string }>(
      tx,
      `SELECT COALESCE((SELECT SUM(quantity) FROM bill_line_items
                         WHERE bill_id = $1 AND product_id = $3), 0)::text AS billed,
              COALESCE((SELECT SUM(ABS(m.quantity)) FROM inventory_movements m
                          JOIN vendor_debit_notes n ON n.id::text = m.source_id::text
                         WHERE m.company_id = $2 AND m.source_type = 'vendor_debit_note'
                           AND m.product_id = $3 AND m.type = 'purchase_return'
                           AND m.reversed_by_movement_id IS NULL AND m.reverses_movement_id IS NULL
                           AND n.bill_id = $1 AND n.company_id = $2 AND n.status <> 'void'), 0)::text AS returned`,
      [billId, companyId, productId]
    );
    const remaining = Math.max(0, Number(r[0]?.billed ?? 0) - Number(r[0]?.returned ?? 0));
    if (qty > remaining) {
      throw new DomainError(
        "DEBIT_NOTE_QUANTITY_EXCEEDS_BILLED",
        409,
        { productId, remaining },
        `Only ${remaining} unit(s) of this item can still be returned against this bill`
      );
    }
  }
}

/**
 * Issue a debit note (vendor credit): Dr A/P total, Cr expense lines, Cr Input VAT (R04-18).
 * It reduces A/P immediately; applying it to a bill settles that bill's open balance.
 */
export async function createDebitNote(args: {
  companyId: string;
  actorId: string;
  input: DebitNoteCreateInput;
  req?: Request;
  /** Run inside the caller's ledger transaction (inbound credit note conversion). */
  tx?: LedgerTx;
}): Promise<{ debitNote: Record<string, unknown> & { id: string }; journalEntryId: string }> {
  const { companyId, input } = args;
  // T-701: a linked note reads the bill's VAT and posted entry under the bill's row lock, so a
  // concurrent bill edit / re-post cannot change them between the read and the note's posting.
  // Open the transaction here and re-enter with it; the bill is locked before the first read.
  if (input.bill_id && !args.tx) {
    return withLedgerTx((tx) => createDebitNote({ ...args, tx }));
  }
  // Inside a caller's transaction (inbound credit note conversion) every read below runs on that
  // transaction: a pool read would wait on the connection the caller holds (T-077).
  const readTx = args.tx;
  if (input.bill_id && readTx) await lockBill(readTx, input.bill_id, companyId);
  let vendorName = input.vendor_name ?? null;
  let vendorId = input.vendor_id ?? null;
  let billVat: DebitNoteBillVat | null = null;
  let billCurrencyRaw: string | null = null;
  // T-615: set from the bill's posted entry for a linked note; null means use the company flag.
  let postedRegistered: boolean | null = null;
  // T-745: a bill with both VAT-bearing and untaxed lines ("mixed") cannot tell which of its
  // lines a note line returns, so a note line must say its vat_rate. billRemainingVatFils caps
  // the VAT of all notes on a supplier-VAT bill at the VAT the bill posted (document fils).
  let billMixed = false;
  let billRemainingVatFils: number | null = null;
  if (input.bill_id) {
    const b = await ledgerQueryable(readTx).query(
      `SELECT vendor_id, vendor_name, currency, exchange_rate, vat_amount,
              COALESCE(reverse_charge, false) AS reverse_charge, COALESCE(is_import, false) AS is_import,
              COALESCE(recoverable_vat_percent, 100) AS recoverable_pct, recoverable_vat_base,
              EXISTS (
                SELECT 1 FROM bill_line_items l WHERE l.bill_id = b.id
                  AND (l.reverse_charge IS TRUE OR l.vat_supply_type = 'reverse_charge')
              ) AS has_reverse_charge_lines,
              EXISTS (
                SELECT 1 FROM bill_line_items l WHERE l.bill_id = b.id
                  AND l.reverse_charge IS NOT TRUE
                  AND l.vat_supply_type IS DISTINCT FROM 'reverse_charge'
                  AND l.vat_amount > 0
              ) AS has_supplier_vat_lines,
              EXISTS (
                SELECT 1 FROM bill_line_items l WHERE l.bill_id = b.id
                  AND l.reverse_charge IS NOT TRUE
                  AND l.vat_supply_type IS DISTINCT FROM 'reverse_charge'
                  AND COALESCE(l.vat_amount, 0) <= 0
                  AND COALESCE(l.amount, 0) <> 0
              ) AS has_untaxed_lines
         FROM vendor_bills b WHERE id = $1 AND company_id = $2`,
      [input.bill_id, companyId]
    );
    if (!b.rows[0]) throw new DomainError("BILL_NOT_FOUND", 404);
    vendorName = vendorName ?? b.rows[0].vendor_name;
    vendorId = vendorId ?? b.rows[0].vendor_id;
    billCurrencyRaw = b.rows[0].currency ?? null;
    // A1 (C2): the note follows the bill's VAT treatment (blocked / partial / reverse charge).
    const br = b.rows[0];
    if (
      !br.is_import &&
      !br.reverse_charge &&
      br.has_reverse_charge_lines &&
      br.has_supplier_vat_lines
    ) {
      throw new DomainError(
        "DEBIT_NOTE_MIXED_BILL_VAT",
        422,
        undefined,
        "Ask your accountant to record this correction. The bill includes both supplier VAT and reverse charge. Contact support if you need help."
      );
    }
    const billBase = await loadBaseCurrency(companyId, readTx);
    const billVatBase = toBase(
      filsOf(br.vat_amount),
      rateTextOf(br as BillRow, billBase),
      isForeign(br as BillRow, billBase)
    );
    // T-615: the note mirrors how the bill actually posted, not today's registration flag. The
    // bill's live entry says whether Input VAT 1050 was debited (and the self-assessed output VAT
    // credited); a bill posted while unregistered has neither, whatever the company is now.
    const posted = await ledgerQueryable(readTx).query(
      `SELECT je.id,
              COALESCE(SUM(CASE WHEN a.vat_type = 'input' THEN ROUND(jl.debit*100) - ROUND(jl.credit*100) END), 0)::bigint AS input_fils,
              COALESCE(SUM(CASE WHEN a.vat_type = 'output' THEN ROUND(jl.credit*100) - ROUND(jl.debit*100) END), 0)::bigint AS output_fils
         FROM journal_entries je
         LEFT JOIN journal_lines jl ON jl.entry_id = je.id
         LEFT JOIN accounts a ON a.id = jl.account_id AND a.is_vat_account IS TRUE
        WHERE je.company_id = $1 AND je.source = $2 AND je.source_id = $3
          AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
        GROUP BY je.id
        ORDER BY je.created_at DESC
        LIMIT 1`,
      [companyId, BILL_JE_SOURCE, input.bill_id]
    );
    const livePosting = posted.rows[0];
    let postedInputFils: number | null = null;
    if (livePosting) {
      postedInputFils = Math.max(0, Number(livePosting.input_fils));
      postedRegistered = postedInputFils > 0 || Number(livePosting.output_fils) > 0;
    }
    if (!br.is_import && !br.reverse_charge && !br.has_reverse_charge_lines) {
      billMixed = br.has_supplier_vat_lines === true && br.has_untaxed_lines === true;
      const usedVat = await ledgerQueryable(readTx).query(
        `SELECT COALESCE(SUM(ROUND(vat_amount * 100)), 0)::bigint AS fils
           FROM vendor_debit_notes
          WHERE bill_id = $1 AND company_id = $2 AND status <> 'void'`,
        [input.bill_id, companyId]
      );
      billRemainingVatFils = Math.max(
        0,
        filsOf(br.vat_amount) - Number(usedVat.rows[0]?.fils ?? 0)
      );
    }
    const pct = Number(br.recoverable_pct);
    billVat = {
      reverseCharge: br.reverse_charge === true || br.has_reverse_charge_lines === true,
      isImport: br.is_import === true,
      vatFils: billVatBase,
      recoverableFils:
        postedInputFils !== null
          ? postedInputFils
          : br.recoverable_vat_base !== null && br.recoverable_vat_base !== undefined
            ? filsOf(br.recoverable_vat_base)
            : pct >= 100
              ? null
              : pct <= 0
                ? 0
                : mulRate(billVatBase, String(pct / 100)),
    };
  }
  const vendor = await resolveVendor(
    companyId,
    { vendor_id: vendorId, vendor_name: vendorName },
    readTx
  );
  if (!vendor?.vendorName)
    throw new DomainError("VENDOR_REQUIRED", 422, undefined, "Vendor is required");
  const companyBase = await loadBaseCurrency(companyId, readTx);
  // T-452: a linked note is in its bill's currency. An omitted currency defaults to the bill's
  // (before the FX rate and VAT plan are computed); a different explicit one is refused, so the
  // cap below always compares like with like.
  const billCurrency = input.bill_id ? documentCurrency(billCurrencyRaw, companyBase) : null;
  const currency = documentCurrency(input.currency, billCurrency ?? companyBase);
  if (billCurrency && currency !== billCurrency) {
    throw new DomainError(
      "CURRENCY_MISMATCH",
      409,
      undefined,
      "Debit note and bill currencies differ"
    );
  }
  const foreign = isForeignCurrency(currency, companyBase);
  const rate = await resolveDocRate(
    companyId,
    currency,
    input.note_date,
    input.exchange_rate ?? null,
    readTx
  );
  const ap = await requireApAccount(companyId, readTx);
  const accounts = await loadCompanyAccounts(companyId, readTx);
  const inputVat = accounts.find((a) => a.isVatAccount && a.vatType === "input" && usable(a));
  const general = await ensureAccountByCode(companyId, ACCOUNT_CODES.GENERAL_EXPENSE, readTx);
  // T-701: a supplier-VAT bill that posted no VAT (zero-rated, exempt, or booked while the
  // company was unregistered) has no VAT to reverse, so a note line never defaults to 5% on it.
  // Reverse-charge and import bills keep their own treatment in planDebitNoteVat.
  const billPostedNoSupplierVat =
    !!billVat &&
    !billVat.reverseCharge &&
    !billVat.isImport &&
    billVat.vatFils <= 0 &&
    postedRegistered !== true;
  if (billMixed && input.lines.some((l) => l.vat_rate === undefined || l.vat_rate === null)) {
    throw new DomainError(
      "DEBIT_NOTE_VAT_RATE_REQUIRED",
      422,
      undefined,
      "This bill has both taxed and untaxed lines: set the VAT rate on every debit note line"
    );
  }
  let lineCalcs = input.lines.map((l) => {
    const vat = l.vat_rate === 0 || billPostedNoSupplierVat ? 0 : mulRate(l.amount, "0.05");
    if (l.account_id && !usable(accounts.find((a) => a.id === l.account_id))) {
      throw new DomainError("ACCOUNT_NOT_FOUND", 404, { accountId: l.account_id });
    }
    return { ...l, vatFils: vat, accountId: l.account_id ?? general.id };
  });
  // T-745: the notes on a supplier-VAT bill together never reverse more VAT than the bill posted,
  // whatever vat_rate they carry (an explicit rate is capped too, pro rata across the lines).
  // The refusal is raised after the total-amount cap below (T-452 first, under the same bill lock):
  // a note over the amount cap is DEBIT_NOTE_EXCEEDS_BILL; the VAT cap covers only notes within it.
  let vatCapError: DomainError | null = null;
  if (billRemainingVatFils !== null) {
    const noteVat = sumFils(lineCalcs.map((l) => l.vatFils));
    if (noteVat > billRemainingVatFils) {
      // A few fils of rounding are capped silently; a real excess is refused, never rewritten.
      if (noteVat - billRemainingVatFils > VAT_CAP_ROUNDING_FILS) {
        vatCapError = new DomainError(
          "DEBIT_NOTE_VAT_EXCEEDS_BILL",
          422,
          { remainingVat: fromFils(billRemainingVatFils) },
          `The VAT on this debit note exceeds the VAT left on the bill (${fromFils(billRemainingVatFils)}). Lower the VAT rate or amount.`
        );
      } else {
        const capped = allocate(
          billRemainingVatFils,
          lineCalcs.map((l) => l.vatFils)
        );
        lineCalcs = lineCalcs.map((l, i) => ({ ...l, vatFils: capped[i] }));
      }
    }
  }
  // C1 (RM1): a debit-note line credits the expense / asset it reverses, never a control account.
  await assertChosenAccountsNotControl(
    companyId,
    input.lines.map((l, i) => ({ field: `lines[${i}].account_id`, accountId: l.account_id })),
    { tx: readTx }
  );
  const subtotal = sumFils(lineCalcs.map((l) => l.amount));
  // T-615: a linked note mirrors its bill's posting; a stand-alone note uses the registration
  // predicate bill posting uses (planBillJournal).
  const vatRegistered =
    postedRegistered ?? (await companyIsVatRegisteredOn(companyId, input.note_date, readTx));
  const vatPlan = planDebitNoteVat(
    lineCalcs.map((l) => ({ amountFils: l.amount, vatFils: l.vatFils })),
    billVat,
    vatRegistered
  );
  const vatFils = vatPlan.vatFils;
  const total = vatPlan.apFils;
  const outputVat =
    vatPlan.treatment === "reverse_charge"
      ? (accounts.find(
          (a) =>
            a.isVatAccount &&
            a.vatType === "output" &&
            a.code === ACCOUNT_CODES.VAT_OUTPUT &&
            usable(a)
        ) ?? accounts.find((a) => a.isVatAccount && a.vatType === "output" && usable(a)))
      : undefined;
  if (vatPlan.recoverableFils > 0 && !inputVat) throw new DomainError("VAT_ACCOUNTS_MISSING", 422);
  if (vatPlan.treatment === "reverse_charge" && vatFils > 0 && !outputVat)
    throw new DomainError("VAT_ACCOUNTS_MISSING", 422);
  await assertRefsOwned(
    readTx
      ? {
          query: async (text: string, params: unknown[]) => ({
            rows: (await ledgerQueryable(readTx).query(text, params)).rows.map((row) => ({
              id: String(row.id),
            })),
          }),
        }
      : pool,
    companyId,
    { product: input.lines.map((l) => l.product_id ?? null) }
  );
  return withLedgerTx(async (tx) => {
    if (input.bill_id) {
      // T-452: bill row first (bills before invoices, same order as applyDebitNote / voidBillPayment),
      // then the cap check under that lock so two concurrent notes cannot both pass it.
      const lockedBill = await lockBill(tx, input.bill_id, companyId);
      // Only a posted bill (A/P actually booked) can be credited; draft, pending, rejected, void,
      // cancelled and NULL-status rows are refused.
      if (!POSTED_BILL_STATES.includes(String(lockedBill.status) as BillState)) {
        throw new DomainError("DEBIT_NOTE_BILL_NOT_POSTED", 409, { status: lockedBill.status });
      }
      // The cap is vendor_bills.total_amount, which is the A/P actually posted (net of any
      // withholding), so a full return of a bill with withholding is capped at that posted A/P.
      // Intended. Note and bill share a currency (checked above), so no currency filter is needed.
      const used = await txRows<{ fils: string }>(
        tx,
        `SELECT COALESCE(SUM(ROUND(total_amount * 100)), 0)::bigint AS fils
           FROM vendor_debit_notes
          WHERE bill_id = $1 AND company_id = $2 AND status <> 'void'`,
        [lockedBill.id, companyId]
      );
      const usedFils = Number(used[0]?.fils ?? 0);
      const billTotalFils = filsOf(lockedBill.total_amount);
      if (usedFils + total > billTotalFils) {
        throw new DomainError("DEBIT_NOTE_EXCEEDS_BILL", 409, {
          remaining: fromFils(Math.max(0, billTotalFils - usedFils)),
        });
      }
    }
    if (input.bill_id) await assertReturnWithinBilled(tx, companyId, input.bill_id, lineCalcs);
    if (vatCapError) throw vatCapError;
    const number =
      input.debit_note_number ??
      `DN-${String(await nextDocNumber(tx, companyId, "debit_note")).padStart(4, "0")}`;
    const rows = await txRows<Record<string, unknown> & { id: string }>(
      tx,
      `INSERT INTO vendor_debit_notes (company_id, vendor_id, vendor_name, debit_note_number, bill_id, note_date,
          currency, exchange_rate, subtotal, vat_amount, total_amount, reason, created_by,
          vat_treatment, recoverable_vat_amount, vat_registered_at_posting)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16) RETURNING *`,
      [
        companyId,
        vendor.vendorId,
        vendor.vendorName,
        number,
        input.bill_id ?? null,
        input.note_date,
        currency,
        rate,
        fromFils(subtotal),
        fromFils(vatFils),
        fromFils(total),
        input.reason,
        args.actorId,
        vatPlan.treatment,
        fromFils(vatPlan.recoverableFils),
        // T-770: the posting-time registration snapshot (the T-696 audit reads it, not the company's
        // current setting). A stand-alone note, or a linked note whose bill has no live posting
        // (postedRegistered null: its VAT decision came from company registration), stores it.
        // A linked note with a live bill posting mirrors that posting: NULL.
        input.bill_id && postedRegistered !== null ? null : vatRegistered,
      ]
    );
    const note = rows[0];
    // Each line credits its net plus the VAT that was never recovered on it (blocked / partial).
    let credits: PostJournalLineInput[] = lineCalcs.map((l, i) => ({
      accountId: l.accountId,
      creditFils: toBase(l.amount + vatPlan.lineCostFils[i], rate, foreign),
      ...journalLine("debitNoteLine", { ref: number, text: l.description }, 255),
    }));
    // A2 (M4): returned stock items leave inventory at cost (variance to COGS), not expense.
    const returned = lineCalcs.map((l, index) => ({ l, index })).filter(({ l }) => !!l.product_id);
    let returnMovements: string[] = [];
    if (returned.length) {
      const plan = await planPurchaseReturnStock(tx, {
        companyId,
        noteId: note.id,
        number,
        date: input.note_date,
        lines: returned.map(({ l, index }) => ({
          index,
          productId: l.product_id!,
          quantity: l.quantity ?? 1,
          creditFils: toBase(l.amount + vatPlan.lineCostFils[index], rate, foreign),
          description: l.description,
        })),
        actorId: args.actorId,
      });
      returnMovements = plan.movementIds;
      credits = [...credits.filter((_, i) => !plan.handled.includes(i)), ...plan.lines];
    }
    const recoverableBase = toBase(vatPlan.recoverableFils, rate, foreign);
    if (recoverableBase > 0 && inputVat) {
      credits.push({
        accountId: inputVat.id,
        creditFils: recoverableBase,
        systemVat: true,
        ...journalLine("inputVatReversal", { ref: number }),
      });
    }
    // Reverse charge: the self-assessed output VAT falls with the consideration (Box 3).
    const rcOutputBase =
      vatPlan.treatment === "reverse_charge" ? toBase(vatFils, rate, foreign) : 0;
    const debits =
      rcOutputBase > 0 && outputVat
        ? [
            {
              accountId: outputVat.id,
              debitFils: rcOutputBase,
              systemVat: true,
              ...journalLine("rcOutputVatReversal", { ref: number }),
            },
          ]
        : [];
    // A2 (M4): a purchase return may carry a debit line (cost variance to COGS).
    const apDebit =
      sumFils(credits.map((c) => (c.creditFils ?? 0) - (c.debitFils ?? 0))) - rcOutputBase;
    const { entry } = await postJournal(
      {
        companyId,
        date: input.note_date,
        ...journalMemo("vendorDebitNote", { ref: number, party: vendor.vendorName }),
        status: "posted",
        source: "vendor_debit_note",
        sourceId: note.id,
        idempotencyKey: `vendor_debit_note:${note.id}`,
        reference: number,
        allowFutureDate: true,
        lines: [
          {
            accountId: ap.id,
            debitFils: apDebit,
            controlLeg: "payables",
            ...journalLine("debitNotePayable", { ref: number }),
            ...(foreign
              ? { foreignCurrency: currency, foreignDebit: fromFils(total), exchangeRate: rate }
              : {}),
          },
          ...debits,
          ...credits,
        ],
      },
      { actorId: args.actorId, tx }
    );
    await afterBillPosted(tx, returnMovements, entry.id);
    // B2 (NM2): a credit to a fixed-asset cost account re-costs the asset the bill capitalised.
    await recostBillAssetsForDebitNote(tx, {
      companyId,
      billId: input.bill_id ?? null,
      date: input.note_date,
      entryId: entry.id,
      noteId: note.id,
      noteNumber: number,
      credits: lineCalcs
        .map((l, i) => ({
          accountId: l.accountId,
          creditFils: l.product_id ? 0 : toBase(l.amount + vatPlan.lineCostFils[i], rate, foreign),
          description: l.description,
        }))
        .filter((c) => c.creditFils > 0),
      actorId: args.actorId,
    });
    return { debitNote: note, journalEntryId: entry.id };
  }, args.tx);
}

/**
 * "bills.createVendorCreditFromInbound" (W4-C residual): a reviewed supplier credit note received
 * as an e-invoice becomes a vendor debit note (Dr A/P / Cr expense / Cr Input VAT). The inbound
 * row is claimed (received -> credit_created) in the same transaction as the debit note, so a
 * second review cannot book it twice. Amounts come from the archived, PINT AE-validated XML.
 */
export async function createVendorCreditFromInbound(args: {
  companyId: string;
  actorId: string;
  inboundId: string;
  input: InboundVendorCreditInput;
  req?: Request;
}) {
  const { companyId, inboundId } = args;
  const row = (
    await pool.query(
      `SELECT id, status, archive_id, debit_note_id, document_type, document_number,
              supplier_trn, supplier_name
         FROM einvoice_inbound_documents WHERE id = $1 AND company_id = $2`,
      [inboundId, companyId]
    )
  ).rows[0] as
    | {
        id: string;
        status: string;
        archive_id: string | null;
        debit_note_id: string | null;
        document_number: string;
        supplier_trn: string | null;
        supplier_name: string | null;
      }
    | undefined;
  if (!row) throw new DomainError("INBOUND_DOCUMENT_NOT_FOUND", 404);
  if (row.debit_note_id || row.status === "credit_created") {
    throw new DomainError(
      "INBOUND_ALREADY_CONVERTED",
      409,
      { debitNoteId: row.debit_note_id },
      "This supplier credit note has already been recorded as a vendor credit"
    );
  }
  if (row.status !== "received" || !row.archive_id) {
    throw new DomainError(
      "INBOUND_NOT_REVIEWABLE",
      409,
      { status: row.status },
      "Only a received, validated supplier document can be converted"
    );
  }
  const archived = (
    await pool.query(`SELECT xml FROM einvoice_archive WHERE id = $1 AND company_id = $2`, [
      row.archive_id,
      companyId,
    ])
  ).rows[0] as { xml: string } | undefined;
  if (!archived) throw new DomainError("INBOUND_ARCHIVE_MISSING", 409);
  const { parseInboundUbl } = await import("./einvoice/inbound");
  const parsed = parseInboundUbl(archived.xml);
  if (parsed.root !== "CreditNote") {
    throw new DomainError(
      "INBOUND_NOT_CREDIT_NOTE",
      409,
      undefined,
      "Only a supplier credit note becomes a vendor credit; invoices become draft bills"
    );
  }
  // T-475: an AE line on a note against a reverse-charge bill carries the 5% self-assessed VAT, so
  // planDebitNoteVat reduces Box 3 / Box 10 with the consideration. A stand-alone note, or one
  // against a bill that is not reverse charge, has no self-assessed VAT to reduce, so an AE line
  // there is refused below (T-481); AE stays at 0 only for an RC bill that self-assessed nothing.
  let billIsReverseCharge = false;
  let billSelfAssessed = false;
  let billIsImport = false;
  let linkedFound = false;
  // T-481: with no bill chosen (bill_id absent), the credit note's own BillingReference names the
  // invoice it corrects. Use it only when exactly one posted bill of this company and this supplier
  // has that number; anything else stays unlinked. An explicit `bill_id: null` means "record it
  // stand-alone": the reviewer declined a bill, so nothing is auto-linked.
  const docSupplierTrn = (row.supplier_trn || parsed.supplierTrn || "").trim() || null;
  const docSupplierName = (row.supplier_name ?? parsed.supplierName ?? "").trim();
  // A bill's TRN: the one on the bill (e-invoice bills often have no vendor-master row), else the vendor's.
  const billTrnSql = `COALESCE(NULLIF(TRIM(b.vendor_trn), ''), NULLIF(TRIM(v.trn), ''))`;
  let linkedBillId: string | null = args.input.bill_id ?? null;
  if (args.input.bill_id === undefined && parsed.referencedDocumentNumber) {
    const matches = (
      await pool.query(
        `SELECT b.id FROM vendor_bills b
           LEFT JOIN vendors v ON v.id = b.vendor_id AND v.company_id = b.company_id
          WHERE b.company_id = $1 AND b.bill_number = $2 AND b.status = ANY($3::text[])
            AND ($4::text IS NOT NULL AND ${billTrnSql} = $4::text
                 OR ${billTrnSql} IS NULL AND lower(trim(b.vendor_name)) = lower($5::text))
          LIMIT 2`,
        [
          companyId,
          parsed.referencedDocumentNumber,
          [...POSTED_BILL_STATES],
          docSupplierTrn,
          docSupplierName,
        ]
      )
    ).rows as Array<{ id: string }>;
    if (matches.length === 1) linkedBillId = matches[0].id;
  }
  let linkedBillNumber: string | null = null;
  if (linkedBillId) {
    const linked = (
      await pool.query(
        `SELECT COALESCE(b.reverse_charge, false) AS reverse_charge,
                EXISTS (SELECT 1 FROM bill_line_items l WHERE l.bill_id = b.id
                  AND (l.reverse_charge IS TRUE OR l.vat_supply_type = 'reverse_charge')) AS has_rc_lines,
                (COALESCE(b.vat_amount, 0) > 0 OR EXISTS (SELECT 1 FROM bill_line_items l
                  WHERE l.bill_id = b.id AND COALESCE(l.vat_amount, 0) > 0
                    AND (l.reverse_charge IS TRUE OR l.vat_supply_type = 'reverse_charge'))
                ) AS self_assessed,
                COALESCE(b.is_import, false) AS is_import,
                b.bill_number, b.vendor_name, ${billTrnSql} AS bill_trn
           FROM vendor_bills b
           LEFT JOIN vendors v ON v.id = b.vendor_id AND v.company_id = b.company_id
          WHERE b.id = $1 AND b.company_id = $2`,
        [linkedBillId, companyId]
      )
    ).rows[0] as
      | {
          reverse_charge: boolean;
          has_rc_lines: boolean;
          self_assessed: boolean;
          is_import: boolean;
          bill_number: string | null;
          vendor_name: string | null;
          bill_trn: string | null;
        }
      | undefined;
    linkedFound = linked !== undefined;
    if (linked) {
      // The bill must belong to the note's supplier: TRN when both sides carry one, else the
      // exact name (trimmed, case-insensitive). createDebitNote stores bill_id without this check.
      const sameParty =
        docSupplierTrn && linked.bill_trn
          ? linked.bill_trn.trim() === docSupplierTrn
          : (linked.vendor_name ?? "").trim().toLowerCase() === docSupplierName.toLowerCase();
      if (!sameParty) {
        throw new DomainError(
          "CREDIT_PARTY_MISMATCH",
          409,
          undefined,
          "This credit note belongs to a different supplier than the bill it is linked to."
        );
      }
      linkedBillNumber = linked.bill_number;
    }
    billIsImport = linked?.is_import === true;
    billIsReverseCharge = linked?.reverse_charge === true || linked?.has_rc_lines === true;
    // A reverse-charge flag with no self-assessed VAT booked leaves nothing for the note to reduce.
    billSelfAssessed = billIsReverseCharge && linked?.self_assessed === true;
  }
  if (linkedBillId && !linkedFound) throw new DomainError("BILL_NOT_FOUND", 404);
  const hasAeLines = parsed.lines.some((l) => Math.abs(l.netFils) > 0 && l.category === "AE");
  // T-481 (a): an AE line corrects a self-assessed supply, so it needs the reverse-charge bill it
  // corrects. Without one nothing self-assessed would be reversed and nobody would be told. The
  // document is not claimed (it stays "received"), so the reviewer can link the bill and retry;
  // receiving the e-invoice itself never reaches this function and is unaffected.
  if (hasAeLines && !billIsReverseCharge) {
    throw new DomainError(
      "INBOUND_CREDIT_AE_NEEDS_RC_BILL",
      422,
      undefined,
      "This credit note has reverse-charge lines. Link the reverse-charge bill this note corrects."
    );
  }
  // collectVendorDebitNotes puts a note's whole subtotal into one treatment, so a note mixing AE
  // lines with other categories against a reverse-charge bill would over-reduce Box 3 / Box 10.
  if (
    billIsReverseCharge &&
    hasAeLines &&
    parsed.lines.some((l) => Math.abs(l.netFils) > 0 && l.category !== "AE")
  ) {
    throw new DomainError(
      "INBOUND_CREDIT_MIXED_RC_LINES",
      422,
      undefined,
      "This credit note mixes reverse-charge lines with other lines against a reverse-charge bill. Ask your accountant to record it manually."
    );
  }
  // T-481 (b): against a reverse-charge bill the debit note books A/P at the net only (the bill's
  // supplier charged no VAT), while a note whose lines are not AE carries the supplier's own tax
  // in its XML payable. Booking it would under-reduce A/P and wrongly cut the self-assessed
  // Box 3 / 10. (AE + other lines was refused above with INBOUND_CREDIT_MIXED_RC_LINES.)
  if (
    billIsReverseCharge &&
    parsed.lines.some((l) => Math.abs(l.netFils) > 0 && l.category !== "AE")
  ) {
    throw new DomainError(
      "INBOUND_CREDIT_NON_RC_AGAINST_RC_BILL",
      422,
      undefined,
      "This credit note has lines that are not reverse charge but the linked bill is. Link the bill this note corrects, or ask your accountant to record it manually."
    );
  }
  // planDebitNoteVat books an import bill's note with no VAT (customs assessed it), which would
  // drop the supplier VAT a standard-rated line carries and leave A/P short of the XML payable.
  if (billIsImport && parsed.lines.some((l) => Math.abs(l.netFils) > 0 && l.category === "S")) {
    throw new DomainError(
      "INBOUND_CREDIT_STANDARD_AGAINST_IMPORT_BILL",
      422,
      undefined,
      "This credit note has standard-rated lines but the linked bill is an import. Link the bill this note corrects, or ask your accountant to record it manually."
    );
  }
  const lines = parsed.lines
    .map((l, i) => ({ l, i }))
    .filter(({ l }) => Math.abs(l.netFils) > 0)
    .map(({ l, i }) => ({
      description: l.description.slice(0, 500),
      // A UBL credit note carries positive amounts; the sign is the document type. The schema
      // takes major units (zMoneyFils converts to fils).
      amount: fromFils(Math.abs(l.netFils)),
      vat_rate: l.category === "S" || (l.category === "AE" && billSelfAssessed) ? 5 : 0,
      account_id: args.input.account_ids?.[i] ?? args.input.account_id ?? null,
    }));
  if (lines.length === 0) throw new DomainError("INBOUND_NO_CREDIT_LINES", 422);
  const input = parseStrict(debitNoteCreateSchema, {
    vendor_name: parsed.supplierName.slice(0, 255),
    debit_note_number: parsed.documentNumber.slice(0, 64),
    bill_id: linkedBillId,
    note_date: parsed.issueDate,
    currency: parsed.currency,
    exchange_rate: parsed.exchangeRate ?? null,
    reason: args.input.reason ?? `Supplier credit note ${parsed.documentNumber}`.slice(0, 500),
    lines,
  });
  await assertPeriodNotLocked(companyId, input.note_date);
  const out = await withLedgerTx(async (tx) => {
    const claimed = await txRows<{ id: string }>(
      tx,
      `UPDATE einvoice_inbound_documents SET status = 'credit_created', error = NULL
        WHERE id = $1 AND company_id = $2 AND status = 'received' AND debit_note_id IS NULL
        RETURNING id`,
      [inboundId, companyId]
    );
    if (!claimed.length) throw new DomainError("INBOUND_ALREADY_CONVERTED", 409);
    const created = await createDebitNote({
      companyId,
      actorId: args.actorId,
      input,
      req: args.req,
      tx,
    });
    await txRows(tx, `UPDATE einvoice_inbound_documents SET debit_note_id = $2 WHERE id = $1`, [
      inboundId,
      created.debitNote.id,
    ]);
    await recordAudit({
      userId: args.actorId,
      companyId,
      action: "bill.inbound.vendor_credit",
      entityType: "vendor_debit_note",
      entityId: created.debitNote.id,
      after: {
        inboundId,
        documentNumber: parsed.documentNumber,
        total: created.debitNote.total_amount,
      },
      req: args.req,
      tx,
    });
    return created;
  });
  return { ...out, inboundId, billId: linkedBillId, billNumber: linkedBillNumber };
}

/** Apply an open debit note to an approved bill (no cash; FX difference posted when rates differ). */
export async function applyDebitNote(args: {
  companyId: string;
  debitNoteId: string;
  actorId: string;
  input: ApplyCreditInput;
}) {
  const { companyId, input } = args;
  const ap = await requireApAccount(companyId);
  const date = input.date ?? todayDubai();
  return withLedgerTx(async (tx) => {
    // T-350: bill first, then the debit note (same order as voidBillPayment).
    const bill = await lockBill(tx, input.bill_id, companyId);
    const noteRows = await txRows<Record<string, string>>(
      tx,
      `SELECT * FROM vendor_debit_notes WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [args.debitNoteId, companyId]
    );
    const note = noteRows[0];
    if (!note) throw new DomainError("DEBIT_NOTE_NOT_FOUND", 404);
    if (note.status === "void") throw new DomainError("DEBIT_NOTE_VOID", 409);
    if (!PAYABLE_BILL_STATES.includes(String(bill.status) as BillState)) {
      throw new DomainError("BILL_NOT_PAYABLE", 409, { status: bill.status });
    }
    const companyBase = await loadBaseCurrency(companyId, tx);
    if (documentCurrency(bill.currency, companyBase) !== note.currency) {
      throw new DomainError(
        "CURRENCY_MISMATCH",
        409,
        undefined,
        "Debit note and bill currencies differ"
      );
    }
    // T-328: a debit note settles only the same vendor's bill (checked before any write).
    if (
      !partiesMatch(
        { id: note.vendor_id, name: note.vendor_name },
        { id: bill.vendor_id, name: bill.vendor_name }
      )
    ) {
      throw new DomainError(
        "CREDIT_PARTY_MISMATCH",
        409,
        undefined,
        "This debit note belongs to a different vendor than the bill."
      );
    }
    const available = filsOf(note.total_amount) - filsOf(note.amount_applied);
    const remaining = filsOf(bill.total_amount) - (await paidFils(tx, bill.id));
    if (input.amount > available)
      throw new DomainError("CREDIT_INSUFFICIENT", 400, { available: fromFils(available) });
    if (input.amount > remaining)
      throw new DomainError("OVERPAYMENT", 400, { remaining: fromFils(remaining) });
    const foreign = isForeign(bill, companyBase);
    const apBase =
      input.amount === remaining
        ? (await currentBillApCreditFils(tx, companyId, bill.id)) -
          (await settledApBaseFils(tx, bill))
        : toBase(input.amount, rateTextOf(bill, companyBase), foreign);
    const noteBase = toBase(input.amount, note.exchange_rate, foreign);
    const fxDiff = noteBase - apBase; // A/P was debited noteBase at issue; the bill needs apBase
    const ins = await txRows<{ id: string }>(
      tx,
      `INSERT INTO bill_payments (bill_id, payment_date, amount, payment_method, reference, kind, status,
          exchange_rate, ap_amount_base, cash_amount_base, fx_difference, source_document_id, created_by)
       VALUES ($1,$2,$3,'other',$4,'vendor_credit','active',$5,$6,$7,$8,$9,$10) RETURNING id`,
      [
        bill.id,
        date,
        fromFils(input.amount),
        note.debit_note_number,
        note.exchange_rate,
        fromFils(apBase),
        fromFils(noteBase),
        fromFils(fxDiff),
        note.id,
        args.actorId,
      ]
    );
    if (fxDiff !== 0) {
      const fx = await fxAccounts(companyId, tx);
      // noteBase > apBase: A/P was over-debited → Cr A/P, Dr FX loss … and vice versa.
      await postJournal(
        {
          companyId,
          date,
          ...journalMemo("fxOnDebitNote", { ref: note.debit_note_number }),
          status: "posted",
          source: "bill_credit_fx",
          sourceId: ins[0].id,
          idempotencyKey: `bill_credit_fx:${ins[0].id}`,
          allowFutureDate: true,
          lines:
            fxDiff > 0
              ? [
                  { accountId: fx.loss.id, debitFils: fxDiff },
                  { accountId: ap.id, creditFils: fxDiff, controlLeg: "payables" as const },
                ]
              : [
                  { accountId: ap.id, debitFils: -fxDiff, controlLeg: "payables" as const },
                  { accountId: fx.gain.id, creditFils: -fxDiff },
                ],
        },
        { actorId: args.actorId, tx }
      );
    }
    const newApplied = filsOf(note.amount_applied) + input.amount;
    await txRows(
      tx,
      `UPDATE vendor_debit_notes SET amount_applied = $2, status = $3 WHERE id = $1`,
      [note.id, fromFils(newApplied), newApplied >= filsOf(note.total_amount) ? "applied" : "open"]
    );
    const settled = await settleStatus(tx, bill);
    return {
      applicationId: ins[0].id,
      billStatus: settled.status,
      amountPaid: Number(fromFils(settled.paidFils)),
    };
  });
}

// ─── Batch payment export (CSV, export only — nothing is paid) ──────────────

export async function batchPaymentCsv(companyId: string, billIds: string[]) {
  const r = await pool.query(
    `SELECT b.id, b.bill_number, b.vendor_name, b.due_date, b.currency, b.total_amount, b.amount_paid, b.status,
            v.iban, v.bank_name, v.trn
       FROM vendor_bills b LEFT JOIN vendors v ON v.id = b.vendor_id
      WHERE b.company_id = $1 AND b.id = ANY($2::uuid[])
      ORDER BY b.due_date NULLS LAST, b.bill_number`,
    [companyId, billIds]
  );
  const header = [
    "bill_id",
    "bill_number",
    "vendor_name",
    "vendor_trn",
    "vendor_iban",
    "vendor_bank",
    "due_date",
    "currency",
    "amount_due",
  ];
  const lines = [header.join(",")];
  const companyBase = await loadBaseCurrency(companyId);
  const skipped: Array<{ billId: string; reason: string }> = [];
  const found = r.rows as Array<Record<string, string | null>>;
  for (const row of found) {
    if (!PAYABLE_BILL_STATES.includes(row.status as BillState)) {
      skipped.push({ billId: String(row.id), reason: `status ${row.status}` });
      continue;
    }
    const due = filsOf(row.total_amount) - filsOf(row.amount_paid);
    if (due <= 0) continue;
    lines.push(
      [
        row.id,
        row.bill_number,
        row.vendor_name,
        row.trn,
        row.iban,
        row.bank_name,
        row.due_date ? new Date(row.due_date).toISOString().slice(0, 10) : "",
        documentCurrency(row.currency, companyBase),
        fromFils(due),
      ]
        .map(csvCell)
        .join(",")
    );
  }
  const missing = billIds.filter((id) => !found.some((row) => row.id === id));
  for (const id of missing) skipped.push({ billId: id, reason: "not found" });
  return { csv: lines.join("\n") + "\n", rows: lines.length - 1, skipped };
}

// ─── Inbound drafts / recurring bills ───────────────────────────────────────

/**
 * Create a DRAFT bill from a structured inbound document (e-invoice, OCR, email intake). The
 * draft has no journal; it goes through the normal submit → approve flow.
 */
function inboundDraftArgs(
  companyId: string,
  actorId: string,
  doc: InboundBillInput
): CreateBillArgs {
  return {
    companyId,
    actorId,
    status: "draft",
    origin: doc.origin ?? "inbound",
    originRef: doc.originRef ?? null,
    input: {
      vendor_name: doc.vendorName,
      vendor_trn: doc.vendorTrn ?? null,
      bill_number: doc.billNumber ?? null,
      bill_date: doc.billDate,
      due_date: doc.dueDate ?? null,
      currency: doc.currency,
      exchange_rate: doc.exchangeRate ?? null,
      reverse_charge: doc.reverseCharge,
      category: doc.category ?? null,
      line_items: doc.lines.map((l) => ({
        description: l.description,
        quantity: l.quantity,
        unit_price: l.unitPrice,
        vat_rate: l.vatRate ?? null,
        vat_supply_type: l.supplyType as never,
        account_id: l.accountId ?? null,
      })),
    } as BillCreateInput,
  };
}

export async function createDraftFromParsedInbound(
  companyId: string,
  actorId: string,
  doc: InboundBillInput,
  /** Runs in the bill's transaction after the draft is written; throwing rolls the bill back. */
  onCreated?: CreateBillArgs["onCreated"]
): Promise<BillWriteResult> {
  return createBill({ ...inboundDraftArgs(companyId, actorId, doc), onCreated });
}

/**
 * Service "bills.createDraftFromInbound": validates a raw inbound document (amounts in major
 * units, see inboundBillSchema) and creates a draft bill.
 */
export async function createDraftFromInbound(
  companyId: string,
  actorId: string,
  raw: unknown
): Promise<BillWriteResult> {
  return createDraftFromParsedInbound(companyId, actorId, parseStrict(inboundBillSchema, raw));
}

/** Prepare the usual inbound draft so its write can commit with the caller's document linkage. */
export async function prepareDraftFromInbound(companyId: string, actorId: string, raw: unknown) {
  return prepareBillCreate(
    inboundDraftArgs(companyId, actorId, parseStrict(inboundBillSchema, raw))
  );
}

/** Whole days from one ISO date to another (UTC calendar days, so no DST drift). */
function daysBetween(fromIso: string, toIso: string): number {
  return Math.round(
    (Date.parse(`${toIso}T00:00:00.000Z`) - Date.parse(`${fromIso}T00:00:00.000Z`)) / 86_400_000
  );
}

function addDays(dateIso: string, days: number): string {
  const d = new Date(`${dateIso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function advance(dateIso: string, frequency: string): string {
  return advanceRunDate(dateIso, frequency) ?? (advanceRunDate(dateIso, "monthly") as string);
}

/**
 * T-707: a recurring template never links to a purchase-order line, so a run cannot re-bill one.
 * Stripped on save and again on run (rows saved before this change may still carry the link).
 */
function stripPoLineLinks<T extends Record<string, unknown>>(template: T): T {
  const items = template.line_items;
  if (!Array.isArray(items)) return template;
  return {
    ...template,
    line_items: items.map((l) => {
      if (!l || typeof l !== "object") return l;
      const { purchase_order_line_id: _po, ...rest } = l as Record<string, unknown>;
      return rest;
    }),
  };
}

export async function createRecurringBill(
  companyId: string,
  actorId: string,
  input: RecurringBillCreateInput
) {
  // C1 (RH1): every occurrence becomes a bill; refuse a control account on the template up front.
  await assertChosenAccountsNotControl(
    companyId,
    (input.template.line_items ?? []).map((l, i) => ({
      field: `template.line_items[${i}].account_id`,
      accountId: l.account_id,
    }))
  );
  // T-464: the template keeps an offset (due_in_days), not a fixed due date, so each occurrence
  // gets its own due date. The template JSON holds it; there is no column.
  const template: Record<string, unknown> = stripPoLineLinks({ ...input.template });
  if (input.template.due_date && input.template.due_in_days === undefined) {
    const offset = daysBetween(input.next_run_on, input.template.due_date);
    if (offset < 0) {
      throw new DomainError(
        "RECURRING_BILL_DUE_BEFORE_START",
        422,
        undefined,
        "The due date is before the first run date"
      );
    }
    template.due_in_days = offset;
  }
  delete template.due_date;
  // T-477: every run resolves the rate for its own date, so a stored rate would only mislead.
  delete template.exchange_rate;
  const r = await pool.query(
    `INSERT INTO recurring_bills (company_id, name, template, frequency, next_run_on, end_on, created_by)
     VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
    [
      companyId,
      input.name,
      JSON.stringify(template),
      input.frequency,
      input.next_run_on,
      input.end_on ?? null,
      actorId,
    ]
  );
  return r.rows[0];
}

/** Create the pending bill for one recurring template occurrence and advance next_run_on. */
export async function runRecurringBill(
  id: string,
  companyId?: string
): Promise<BillWriteResult | null> {
  const r = await pool.query(
    `SELECT *, next_run_on::date::text AS run_on_date, end_on::date::text AS end_on_date
       FROM recurring_bills WHERE id = $1 AND ($2::uuid IS NULL OR company_id = $2)`,
    [id, companyId ?? null]
  );
  const rec = r.rows[0];
  if (!rec) throw new DomainError("RECURRING_BILL_NOT_FOUND", 404);
  if (!rec.is_active) return null;
  const runOn: string = rec.run_on_date;
  if (rec.end_on_date && runOn > rec.end_on_date) {
    await pool.query(`UPDATE recurring_bills SET is_active = false WHERE id = $1`, [id]);
    return null;
  }
  const t = rec.template as Record<string, unknown> & { due_in_days?: number };
  const dueInDays = typeof t.due_in_days === "number" ? t.due_in_days : null;
  // T-464: the stored rate is the day the template was saved; resolveDocRate fetches the rate for
  // runOn (and the run fails and retries when a foreign currency has none).
  const { due_in_days: _drop, exchange_rate: _staleRate, ...rawTemplate } = t;
  const template = stripPoLineLinks(rawTemplate);
  let due: string | null = (template.due_date as string | null) ?? null;
  let needsTerms = false;
  if (dueInDays !== null) {
    due = addDays(runOn, dueInDays);
  } else if (due) {
    // Rows saved before T-464 hold a fixed due date. Keep its offset from the template's own
    // bill date when it has one; a date before this occurrence falls back to vendor terms.
    const billDate = typeof template.bill_date === "string" ? template.bill_date : null;
    if (billDate && daysBetween(billDate, due) >= 0)
      due = addDays(runOn, daysBetween(billDate, due));
    else needsTerms = due < runOn;
  }
  // T-477: a stale fixed date is dropped so createBill applies the terms of the vendor that
  // prepareBill resolves (by id, name or TRN); onCreated falls back to the run date below.
  if (needsTerms) due = null;
  const alreadyClaimed = new Error("Recurring occurrence already claimed");
  try {
    return await createBill({
      companyId: rec.company_id,
      actorId: rec.created_by,
      status: "pending",
      origin: "recurring",
      originRef: rec.id,
      input: { ...(template as unknown as BillCreateInput), bill_date: runOn, due_date: due },
      onCreated: async (tx, bill) => {
        if (needsTerms && !bill.due_date) {
          await txRows(
            tx,
            `UPDATE vendor_bills SET due_date = $2 WHERE id = $1 AND company_id = $3`,
            [bill.id, runOn, rec.company_id]
          );
        }
        const claimed = await txRows(
          tx,
          `UPDATE recurring_bills SET next_run_on = $2, last_bill_id = $4
            WHERE id = $1 AND is_active AND next_run_on = $3 RETURNING id`,
          [id, advance(runOn, rec.frequency), runOn, bill.id]
        );
        if (!claimed.length) throw alreadyClaimed;
      },
    });
  } catch (error) {
    if (error === alreadyClaimed) return null;
    throw error;
  }
}

export async function runDueRecurringBills(today = todayDubai()) {
  const due = await pool.query(
    `SELECT id, company_id, name, frequency, next_run_on::date::text AS run_on_date FROM recurring_bills WHERE is_active = true AND next_run_on <= $1::date ORDER BY next_run_on LIMIT 500`,
    [today]
  );
  // WQ7: templates of companies that switched "Recurring bills" off in Automations are skipped.
  const automations = await import("../platform/company-automations");
  const off = await automations.companiesWithAutomationOff("recurringBills");
  const runs = new Map<
    string,
    { created: number; failed: number; error: string | null; skips: string[] }
  >();
  let created = 0;
  for (const row of due.rows) {
    const companyId = String(row.company_id);
    if (off.has(companyId)) continue;
    if (!runs.has(companyId) && !(await automations.automationWritesAllowed(companyId))) {
      off.add(companyId);
      continue;
    }
    const run = runs.get(companyId) ?? { created: 0, failed: 0, error: null, skips: [] };
    runs.set(companyId, run);
    try {
      if (await runRecurringBill(row.id)) {
        created++;
        run.created++;
      }
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code === "PERIOD_LOCKED" || code === "PERIOD_SOFT_LOCKED") {
        // T-329: do not retry a locked date forever. Skip this occurrence, move on, and record it.
        const advanced = await pool.query(
          `UPDATE recurring_bills SET next_run_on = $2 WHERE id = $1 AND is_active AND next_run_on = $3::date`,
          [row.id, advance(row.run_on_date, row.frequency), row.run_on_date]
        );
        // Only the runner that advanced the row reports and audits the skip (no double audit).
        if (!advanced.rowCount) continue;
        const msg = `Recurring bill "${row.name}" was not created for ${row.run_on_date}: that period is locked. The occurrence was skipped; enter it manually or reopen the period if it is still needed`;
        run.skips.push(msg);
        await recordAudit({
          companyId,
          action: "bill.recurring_occurrence_skipped",
          entityType: "recurring_bill",
          entityId: String(row.id),
          extra: { name: row.name, skippedDate: row.run_on_date, lockCode: code },
        });
        run.failed++;
        log.warn(
          { recurringBillId: row.id, skipped: row.run_on_date, code },
          "Recurring bill occurrence skipped: period locked"
        );
        continue;
      }
      run.failed++;
      run.error = (err as Error).message;
      log.error({ recurringBillId: row.id, err: (err as Error).message }, "Recurring bill failed");
    }
  }
  for (const [companyId, run] of runs) {
    // Skip notices and any other failure of the run are kept side by side (T-329).
    // The retryable error goes first so it survives the 500-char cut of last_error.
    const messages = [...(run.error ? [run.error] : []), ...run.skips];
    await automations.recordAutomationRun(
      "recurringBills",
      companyId,
      run.failed > 0 ? "failed" : "ok",
      { created: run.created, failed: run.failed },
      messages.length ? messages.join("; ") : null
    );
  }
  return created;
}

// ─── Registration ───────────────────────────────────────────────────────────

export type BillsRecordPayment = typeof recordBillPayment;
export type BillsCreateDraftFromInbound = typeof createDraftFromInbound;

/** Idempotent: safe to call on every app build. */
/**
 * "bills.reversePayment" — the bank-unmatch seam (W3-C): void the payment through
 * voidBillPayment (kernel reversal + reversal row + status restore), optionally inside the
 * caller's ledger transaction. The bill id is looked up when the caller does not know it.
 */
export async function reverseBillPayment(input: {
  companyId: string;
  paymentId: string;
  billId?: string | null;
  actorId: string;
  reason: string;
  tx?: LedgerTx;
  /** T-437: set only by the bank-reconciliation unmatch / compensation seam. */
  allowBankMatched?: boolean;
}): Promise<{ billStatus: BillState; amountPaid: number } | null> {
  let billId = input.billId ?? null;
  if (!billId) {
    const rows = await txRows<{ bill_id: string }>(
      input.tx ?? db,
      `SELECT bp.bill_id FROM bill_payments bp JOIN vendor_bills vb ON vb.id = bp.bill_id
        WHERE bp.id = $1 AND vb.company_id = $2`,
      [input.paymentId, input.companyId]
    );
    billId = rows[0]?.bill_id ?? null;
    if (!billId) throw new DomainError("PAYMENT_NOT_FOUND", 404);
  }
  return voidBillPayment({
    billId,
    paymentId: input.paymentId,
    companyId: input.companyId,
    actorId: input.actorId,
    reason: input.reason,
    tx: input.tx,
    allowBankMatched: input.allowBankMatched,
  });
}

export function registerBillServices(): void {
  if (!has("bills.tagLines")) provide("bills.tagLines", tagBillLines);
  if (!has("bills.recordPayment")) provide("bills.recordPayment", recordBillPayment);
  if (!has("bills.reversePayment")) provide("bills.reversePayment", reverseBillPayment);
  if (!has("bills.createDraftFromInbound"))
    provide("bills.createDraftFromInbound", createDraftFromInbound);
  if (!has("bills.prepareDraftFromInbound"))
    provide("bills.prepareDraftFromInbound", prepareDraftFromInbound);
  if (!has("bills.createVendorCreditFromInbound"))
    provide("bills.createVendorCreditFromInbound", createVendorCreditFromInbound);
  if (!listJobs().some((j) => j.name === "bills.recurring")) {
    registerJob({
      name: "bills.recurring",
      cron: "37 1 * * *",
      description: "Create bills from due recurring bill templates",
      run: async () => {
        await runDueRecurringBills();
      },
    });
  }
}

/**
 * Void a vendor debit note (mirror of voidCreditNote). One ledger transaction: lock the note,
 * refuse while any of it is applied to a bill, mirror-reverse its journal (the kernel enforces
 * VAT_PERIOD_FILED and period locks), put returned stock back, set status 'void' and audit.
 * Idempotent: an already-void note is returned unchanged.
 */
export async function voidDebitNote(args: {
  companyId: string;
  debitNoteId: string;
  actorId: string;
  reason: string;
  req?: Request;
}) {
  const { companyId } = args;
  return withLedgerTx(async (tx) => {
    // Company-scoped lock: another tenant's note is simply not found (404).
    const noteRows = await txRows<Record<string, string>>(
      tx,
      `SELECT * FROM vendor_debit_notes WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [args.debitNoteId, companyId]
    );
    const note = noteRows[0];
    if (!note) throw new DomainError("DEBIT_NOTE_NOT_FOUND", 404);
    if (note.status === "void") return { debitNote: note, alreadyVoid: true };
    const active = await txRows<{ n: string }>(
      tx,
      `SELECT count(*)::text AS n FROM bill_payments
        WHERE kind = 'vendor_credit' AND status = 'active' AND source_document_id = $1`,
      [note.id]
    );
    if (Number(active[0]?.n ?? 0) > 0 || filsOf(note.amount_applied) > 0) {
      throw new DomainError(
        "DEBIT_NOTE_APPLIED",
        409,
        { applied: note.amount_applied },
        "This debit note has been applied to a bill. Void those applications first."
      );
    }
    // A debit note that re-costed a capitalised asset cannot be voided blindly (the asset cost
    // would stay reduced); refuse instead of leaving the register out of step with the ledger.
    const recosted = await txRows<{ n: string }>(
      tx,
      `SELECT count(*)::text AS n
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id AND jl.credit > 0
         JOIN fixed_assets fa ON fa.cost_account_id = jl.account_id
                             AND fa.company_id = je.company_id AND fa.source_bill_id = $3
        WHERE je.company_id = $1 AND je.source = 'vendor_debit_note' AND je.source_id = $2
          AND je.reversed_by_entry_id IS NULL`,
      [companyId, note.id, note.bill_id]
    );
    if (note.bill_id && Number(recosted[0]?.n ?? 0) > 0) {
      throw new DomainError(
        "DEBIT_NOTE_ASSET_RECOSTED",
        409,
        undefined,
        "This debit note re-costed a fixed asset; adjust the asset before voiding it"
      );
    }
    // Stocktakes hold their product locks while taking the journal-number lock.
    await lockDocumentProducts(tx, {
      companyId,
      sourceType: "vendor_debit_note",
      sourceId: note.id,
    });
    // T-696: a correction posted by the T-696 ops script (input VAT moved back to cost) goes with
    // the note. Lock the note's entries and any correction in id order before reversing.
    await txRows(
      tx,
      `SELECT id FROM journal_entries
        WHERE company_id = $1 AND source_id = $2 AND source IN ('vendor_debit_note', $3)
        ORDER BY id FOR UPDATE`,
      [companyId, note.id, DEBIT_NOTE_VAT_FIX_SOURCE]
    );
    await reverseBySource(
      companyId,
      "vendor_debit_note",
      note.id,
      { void: true, reason: args.reason, source: "vendor_debit_note_void", sourceId: note.id },
      { actorId: args.actorId, tx }
    );
    await reverseBySource(
      companyId,
      DEBIT_NOTE_VAT_FIX_SOURCE,
      note.id,
      {
        void: true,
        reason: args.reason,
        source: `${DEBIT_NOTE_VAT_FIX_SOURCE}_void`,
        sourceId: note.id,
      },
      { actorId: args.actorId, tx }
    );
    if (has("inventory.onDebitNoteVoided")) {
      await resolve<(tx: LedgerTx, a: Record<string, unknown>) => Promise<unknown>>(
        "inventory.onDebitNoteVoided"
      )(tx, {
        companyId,
        debitNoteId: note.id,
        number: note.debit_note_number,
        userId: args.actorId,
      });
    }
    const upd = await txRows<Record<string, string>>(
      tx,
      `UPDATE vendor_debit_notes SET status = 'void' WHERE id = $1 AND company_id = $2 RETURNING *`,
      [note.id, companyId]
    );
    await recordAudit({
      userId: args.actorId,
      companyId,
      action: "debit_note.void",
      entityType: "vendor_debit_note",
      entityId: note.id,
      before: note,
      after: { ...upd[0], voidReason: args.reason },
      req: args.req,
      tx,
    });
    return { debitNote: upd[0], alreadyVoid: false };
  });
}
