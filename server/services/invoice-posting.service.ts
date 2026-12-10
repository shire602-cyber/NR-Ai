// Sales ledger: revenue recognition, void, credit notes and debit notes (W3-A).
//
// Every journal goes through the ledger kernel (server/ledger). Policy:
//
//   * Issue (draft -> sent/posted) posts ONE entry, atomically with the status
//     change, inside the invoice's document lock:
//       Dr  Accounts Receivable                       total
//       Cr  revenue account per supply-type role       net (after discounts)
//             standard 4010 · zero-rated 4060 · exempt 4070 · out of scope 4035
//       Cr  VAT Payable (Output VAT)                  VAT
//     Foreign-currency documents post every line at the invoice's rate with
//     the original amounts on the line (foreignCurrency / foreign*).
//   * Void reverses the ORIGINAL entry through reverseBySource (exact mirror:
//     same accounts, base amounts, foreign amounts, rate, cost centre). Never
//     recomputed from document totals (R03-01, R03-04).
//   * A credit note reverses the original revenue / VAT legs proportionally per
//     original account, in base currency at the original rate; the part of the
//     credit that exceeds the invoice's open balance becomes a customer credit
//     (liability) instead of a negative receivable (R03-08, R03-21, R03-22).
//
// Status is server-owned and moves only through `invoiceMachine`
// (invoice-state-machine.ts) with conditional transitionRow updates.

import { todayDubai } from "@shared/accounting-date";
import { type JournalLineKey, journalLine, journalMemo } from "@shared/journal-memo";
import Decimal from "decimal.js";
import { and, eq, inArray, sql } from "drizzle-orm";
import { parseEInvoiceTransaction } from "../../shared/validators/sales-documents";
import { db } from "../db";
import {
  accounts,
  companies,
  customerContacts,
  customerCredits,
  invoiceLines,
  invoices,
  journalLines,
  products as products_,
  type CustomerCredit,
  type Invoice,
  type InvoiceLine,
} from "../../shared/schema";
import { createLogger } from "../config/logger";
import { DomainError } from "../errors";
import { lockDocumentInTx, withDocumentLock, LOCK_NS } from "./document-lock";
import {
  DEFAULT_BASE_CURRENCY,
  documentCurrency,
  isForeignCurrency,
  loadBaseCurrency,
  postJournal,
  reverseBySource,
  transitionRow,
  type LedgerTx,
  type PostJournalLineInput,
} from "../ledger";
import { allocate, fromFils, mulRate, RATE_DECIMALS, sumFils, toFils } from "../../shared/money";
import {
  REVENUE_ACCOUNT_CODES,
  revenueRoleForCode,
  type RevenueAccountRole,
  type SupplyType,
} from "../../shared/vat-classification";
import { defaultChartOfAccounts } from "../defaultChartOfAccounts";
import { recordFirstActionSafe } from "./growth/activation-ledger";
import { allocateInvoiceNumber, type InvoiceDocType } from "./invoice-numbering.service";
import {
  computeSalesDocument,
  readStoredInvoiceLineAmounts,
  storedLineToTotalsInput,
  sumSalesLines,
  type SalesDocumentTotals,
} from "./document-totals.service";
import { invoiceMachine, settlementStatus } from "./invoice-state-machine";
import {
  assertNoDeliveredEInvoice,
  assertNoOutstandingEInvoiceHandoff,
  getEInvoiceDocument,
  upsertEInvoiceDocument,
} from "./einvoice/store";
import { canEditEInvoiceTransaction } from "./einvoice/applicability";
import { has, resolve } from "../platform/service-registry";
import { capApplyArBaseFils, loadInvoiceArResidual } from "./invoice-ar-residual";
import type { FxGetRate, RateResult } from "./fx";
import { salesTaxPointSql } from "../tax/sales-tax-point";
import { receivableSettlementPartsSql } from "../reporting/settlement";
import {
  claimRequestKey,
  requestResultGone,
  storeRequestKey,
  type RequestKeyScope,
} from "./request-keys";
import { idOf } from "./request-key-replays";

// W4-B inventory / COGS hooks (provided by server/services/inventory), and C2 the fixed-asset
// disposal hooks (server/services/fixed-assets/disposal-credit.ts). Called on the document's
// transaction so stock, cost of sales and the disposal result commit atomically with the entry.
type InventoryHook = (tx: LedgerTx, args: Record<string, unknown>) => Promise<unknown>;
async function inventoryHook(name: string, tx: LedgerTx, args: Record<string, unknown>) {
  if (has(name)) await resolve<InventoryHook>(name)(tx, args);
}

/** Locked bundle-component snapshot returned by inventory.lockSalesProducts (opaque here). */
type SalesLockSnapshot = Map<string, Array<{ productId: string; quantity: number }>>;
type SalesLockHook = (
  tx: LedgerTx,
  args: { companyId: string; lines: unknown[] }
) => Promise<SalesLockSnapshot>;
/** Lock the document's products and return the snapshot (undefined when inventory is absent). */
async function lockSalesProductsHook(
  tx: LedgerTx,
  companyId: string,
  lines: unknown[]
): Promise<SalesLockSnapshot | undefined> {
  if (!has("inventory.lockSalesProducts")) return undefined;
  return resolve<SalesLockHook>("inventory.lockSalesProducts")(tx, { companyId, lines });
}

const log = createLogger("invoice-posting");

/**
 * @deprecated W5-C (R14-19): the base currency is per company — use
 * `loadBaseCurrency(companyId, tx)` / `baseCurrencyOf(company)` from server/ledger.
 * Kept only as the default for modules that have not moved yet.
 */
export const BASE_CURRENCY = DEFAULT_BASE_CURRENCY;

/** Ledger codes used by the sales cycle. */
export const SALES_CODES = {
  AR: "1040",
  VAT_OUTPUT: "2020",
  REVENUE_ALT: "4020",
  CUSTOMER_CREDITS: "2055",
  CUSTOMER_ADVANCES: "2050",
  FX_GAIN: "4090",
  FX_LOSS: "5140",
} as const;

const ISSUED_STATUSES = ["sent", "posted", "partial", "paid"] as const;
export function isIssuedStatus(status: string | null | undefined): boolean {
  return (ISSUED_STATUSES as readonly string[]).includes(String(status));
}

type AccountRow = typeof accounts.$inferSelect;

const EXTRA_ACCOUNT_SPECS: Record<
  string,
  Pick<AccountRow, "nameEn" | "nameAr" | "type" | "subType" | "description">
> = {
  [SALES_CODES.CUSTOMER_CREDITS]: {
    nameEn: "Customer Credit Balances",
    nameAr: "أرصدة دائنة للعملاء",
    type: "liability",
    subType: "current_liability",
    description: "Credit notes and refunds owed to customers (W3-A)",
  },
  [REVENUE_ACCOUNT_CODES.out_of_scope_revenue]: {
    nameEn: "Out-of-Scope Sales",
    nameAr: "مبيعات خارج النطاق",
    type: "income",
    subType: "operating_revenue",
    description: "Sales outside the scope of UAE VAT (T-611); reported as revenue",
  },
};

/** Find an account by code, creating it from the default chart when missing. */
async function getOrCreateAccount(tx: LedgerTx, companyId: string, code: string): Promise<string> {
  const [found] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.companyId, companyId), eq(accounts.code, code)));
  if (found) {
    // T-611: 4035 is the system account this module creates for out-of-scope sales. A tenant's
    // own account on that code is never adopted (nor matched by name): they recode it first.
    if (code === REVENUE_ACCOUNT_CODES.out_of_scope_revenue) {
      const [row] = await tx
        .select({ type: accounts.type, isSystem: accounts.isSystemAccount })
        .from(accounts)
        .where(eq(accounts.id, found.id));
      if (row?.type !== "income" || row.isSystem !== true) {
        throw new DomainError("OUT_OF_SCOPE_ACCOUNT_INVALID", 422, { code });
      }
    }
    return found.id;
  }
  const tpl = defaultChartOfAccounts.find((a) => a.code === code);
  const spec = tpl
    ? {
        nameEn: tpl.nameEn,
        nameAr: tpl.nameAr,
        type: tpl.type,
        subType: tpl.subType,
        description: tpl.description,
        isVatAccount: tpl.isVatAccount,
        vatType: tpl.vatType,
      }
    : { ...EXTRA_ACCOUNT_SPECS[code], isVatAccount: false, vatType: null };
  if (!spec?.nameEn) throw new DomainError("CHART_OF_ACCOUNTS_MISSING", 422, { code });
  const [created] = await tx
    .insert(accounts)
    .values({
      companyId,
      code,
      nameEn: spec.nameEn,
      nameAr: spec.nameAr ?? null,
      description: spec.description ?? null,
      type: spec.type,
      subType: spec.subType ?? null,
      isVatAccount: spec.isVatAccount ?? false,
      vatType: spec.vatType ?? null,
      isSystemAccount: true,
    })
    .onConflictDoNothing()
    .returning({ id: accounts.id });
  if (created) {
    log.info({ companyId, code }, "Created missing sales-cycle account");
    return created.id;
  }
  const [again] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(and(eq(accounts.companyId, companyId), eq(accounts.code, code)));
  return again.id;
}

export interface SalesAccounts {
  ar: string;
  vatOutput: string | null;
  revenue: Record<RevenueAccountRole, string>;
}

/**
 * Resolve the accounts a sales document posts to. A chart without A/R or a
 * standard revenue account is "not seeded" (422); the supply-type accounts
 * (4060 / 4070 / 4035) are created on demand so the split is never folded
 * back into 4010.
 */
export async function resolveSalesAccounts(
  tx: LedgerTx,
  companyId: string,
  needed: { roles: Set<RevenueAccountRole>; vat: boolean }
): Promise<SalesAccounts> {
  const rows: AccountRow[] = await tx
    .select()
    .from(accounts)
    .where(eq(accounts.companyId, companyId));
  const ar = rows.find((a) => a.code === SALES_CODES.AR && a.isSystemAccount);
  const standard =
    rows.find(
      (a) =>
        a.isSystemAccount && a.type === "income" && a.code === REVENUE_ACCOUNT_CODES.standard_sales
    ) ??
    rows.find(
      (a) => a.isSystemAccount && a.type === "income" && a.code === SALES_CODES.REVENUE_ALT
    );
  if (!ar || !standard) {
    throw new DomainError(
      "CHART_OF_ACCOUNTS_MISSING",
      422,
      { missing: !ar ? SALES_CODES.AR : REVENUE_ACCOUNT_CODES.standard_sales },
      "Revenue accounts are missing from the chart of accounts. Seed the default chart first (POST /api/companies/:id/seed-accounts)."
    );
  }
  const vat = rows.find(
    (a) => a.isVatAccount && a.vatType === "output" && a.code === SALES_CODES.VAT_OUTPUT
  );
  if (needed.vat && !vat) {
    throw new DomainError(
      "VAT_ACCOUNT_MISSING",
      422,
      { code: SALES_CODES.VAT_OUTPUT },
      "Output VAT was charged but the VAT Payable account (2020) is missing from the chart of accounts."
    );
  }
  const revenue: Record<RevenueAccountRole, string> = {
    standard_sales: standard.id,
    zero_rated_sales: "",
    exempt_sales: "",
    out_of_scope_revenue: "",
  };
  for (const role of needed.roles) {
    if (role === "standard_sales") continue;
    revenue[role] = await getOrCreateAccount(tx, companyId, REVENUE_ACCOUNT_CODES[role]);
  }
  return { ar: ar.id, vatOutput: vat?.id ?? null, revenue };
}

export async function getCustomerCreditAccount(tx: LedgerTx, companyId: string): Promise<string> {
  return getOrCreateAccount(tx, companyId, SALES_CODES.CUSTOMER_CREDITS);
}

export async function getFxAccounts(
  tx: LedgerTx,
  companyId: string
): Promise<{ gain: string; loss: string }> {
  return {
    gain: await getOrCreateAccount(tx, companyId, SALES_CODES.FX_GAIN),
    loss: await getOrCreateAccount(tx, companyId, SALES_CODES.FX_LOSS),
  };
}

export async function getArAccount(tx: LedgerTx, companyId: string): Promise<string> {
  const [ar] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(
      and(
        eq(accounts.companyId, companyId),
        eq(accounts.code, SALES_CODES.AR),
        eq(accounts.isSystemAccount, true)
      )
    );
  if (!ar) throw new DomainError("CHART_OF_ACCOUNTS_MISSING", 422, { missing: SALES_CODES.AR });
  return ar.id;
}

// ─── Helpers ────────────────────────────────────────────────────────────────

/** Rate (company base per 1 document unit) of a stored document; "1" when it is in the base. */
export function invoiceRate(
  invoice: { currency?: string | null; exchangeRate?: unknown },
  baseCurrency: string
): string {
  const currency = documentCurrency(invoice.currency, baseCurrency);
  if (currency === baseCurrency) return "1";
  const r = Number(invoice.exchangeRate);
  if (!Number.isFinite(r) || r <= 0) {
    throw new DomainError(
      "NO_EXCHANGE_RATE",
      422,
      { currency },
      `No exchange rate on the ${currency} invoice`
    );
  }
  return String(invoice.exchangeRate);
}

function isForeign(invoice: { currency?: string | null }, baseCurrency: string): boolean {
  return isForeignCurrency(invoice.currency, baseCurrency);
}

export function toBase(docFils: number, rate: string): number {
  if (docFils === 0) return 0;
  if (rate === "1") return docFils;
  return mulRate(docFils, rate);
}

const dateOnly = (d: Date | string) =>
  (d instanceof Date ? d : new Date(d)).toISOString().slice(0, 10);

const REMAINING_CREDIT_SOURCE = "remaining_credit";

/** Compute a stored document's totals from its stored lines. */
export function totalsForStoredDocument(
  invoice: Pick<
    Invoice,
    "discountType" | "discountValue" | "reverseCharge" | "vatAmount" | "source"
  >,
  lines: InvoiceLine[]
): SalesDocumentTotals {
  const stored = readStoredInvoiceLineAmounts(invoice, lines).map((amount, i) => {
    const line = lines[i];
    if (!amount || line.documentDiscountAmount == null) return null;
    const lineDiscountFils = Math.abs(toFils(line.discountAmount));
    const documentDiscountFils = Math.abs(toFils(line.documentDiscountAmount));
    const priceFils = amount.netFils + (line.marginScheme ? amount.vatFils : 0);
    return {
      ...amount,
      grossFils: priceFils + lineDiscountFils + documentDiscountFils,
      lineDiscountFils,
      documentDiscountFils,
    };
  });
  const legacy = stored.some((line) => line === null)
    ? computeSalesDocument(
        lines.map((line) =>
          storedLineToTotalsInput({
            ...line,
            quantity: Math.abs(Number(line.quantity)),
            unitPrice: Math.abs(Number(line.unitPrice)),
          })
        ),
        invoice
      )
    : null;
  const totals = sumSalesLines(stored.map((line, i) => line ?? legacy!.lines[i]));
  // Use the tax printed on the document, including on invoices issued under the earlier
  // rounding method and credits that clear the exact VAT remaining after partial credits.
  const vatFils = toFils(Math.abs(Number(invoice.vatAmount)), { rounding: "halfUp" });
  if (invoice.source === REMAINING_CREDIT_SOURCE) {
    // Generated credits have one line per treatment. The margin line's price includes its
    // allocated VAT. The rest of the printed VAT belongs to the ordinary standard-rated line.
    let marginVatFils = 0;
    for (const [i, line] of totals.lines.entries()) {
      line.netFils = Math.abs(toFils(lines[i].netAmount ?? 0, { rounding: "halfUp" }));
      if (line.marginFils !== null) {
        line.marginFils =
          line.netFils - toFils(lines[i].marginPurchaseCost ?? 0, { rounding: "halfUp" });
        line.vatFils = line.grossFils - line.netFils;
        marginVatFils += line.vatFils;
      }
    }
    const ordinary = totals.lines.find(
      (line) => line.classification.chargedVatRate > 0 && line.marginFils === null
    );
    if (ordinary) ordinary.vatFils = vatFils - marginVatFils;
    totals.subtotalFils = sumFils(totals.lines.map((line) => line.netFils));
  }
  return { ...totals, vatFils, totalFils: totals.subtotalFils + vatFils };
}

/** Evaluate under the invoice lock to order new VAT claims and receipts across transactions.
 * Historical claims can have a transaction-start timestamp from before their settlement read.
 */
export function invoiceVatEventTime(companyId: string, invoiceId: string) {
  return sql`GREATEST(clock_timestamp() AT TIME ZONE 'UTC',
    (SELECT MAX(created_at) + interval '1 microsecond'
       FROM invoice_payments WHERE company_id = ${companyId} AND invoice_id = ${invoiceId}),
    (SELECT MAX(created_at) + interval '1 microsecond'
       FROM bad_debt_relief_claims WHERE company_id = ${companyId} AND invoice_id = ${invoiceId}))`;
}

/** Lock the invoice row (FOR UPDATE) inside `tx` and return it. */
export async function lockInvoice(tx: LedgerTx, invoiceId: string, companyId: string) {
  const res = await tx.execute(
    sql`SELECT id FROM invoices WHERE id = ${invoiceId} AND company_id = ${companyId} FOR UPDATE`
  );
  const rows = ((res as { rows?: unknown[] }).rows ?? res) as unknown[];
  if (!rows.length) throw new DomainError("INVOICE_NOT_FOUND", 404);
  const [row] = await tx.select().from(invoices).where(eq(invoices.id, invoiceId));
  return row as Invoice;
}

/**
 * Settlement figures for an invoice in its own currency (fils) — the one settlement rule in
 * server/reporting/settlement.ts (D5c), shared with aging, the dashboard and the invoice list.
 */
export async function invoiceSettlement(
  tx: LedgerTx,
  invoiceId: string
): Promise<{ paidFils: number; creditedFils: number; appliedFils: number }> {
  const parts = receivableSettlementPartsSql("si");
  const res = await tx.execute(sql`
    SELECT ${sql.raw(parts.paid)}::text AS paid,
           ${sql.raw(parts.credited)}::text AS credited,
           ${sql.raw(parts.applied)}::text AS applied
      FROM invoices si WHERE si.id = ${invoiceId}
  `);
  const row = (((res as { rows?: unknown[] }).rows ?? res) as Array<Record<string, string>>)[0];
  return {
    paidFils: toFils(row?.paid ?? "0", { rounding: "halfUp" }),
    creditedFils: toFils(row?.credited ?? "0", { rounding: "halfUp" }),
    appliedFils: toFils(row?.applied ?? "0", { rounding: "halfUp" }),
  };
}

/** Open (unsettled) balance of an invoice, in its currency (fils, never negative). */
export async function invoiceOpenFils(tx: LedgerTx, invoice: Invoice): Promise<number> {
  const s = await invoiceSettlement(tx, invoice.id);
  const totalFils = toFils(invoice.total, { rounding: "halfUp" });
  return Math.max(0, totalFils - s.paidFils - s.creditedFils - s.appliedFils);
}

/**
 * Move an issued invoice to the status its settlement implies (sent/posted →
 * partial → paid, and back when a credit note is voided). Conditional update
 * through the invoice state machine.
 */
export async function refreshSettlementStatus(tx: LedgerTx, invoiceId: string): Promise<Invoice> {
  const [inv] = await tx.select().from(invoices).where(eq(invoices.id, invoiceId));
  if (!inv || !isIssuedStatus(inv.status)) return inv;
  const s = await invoiceSettlement(tx, invoiceId);
  const totalFils = toFils(inv.total, { rounding: "halfUp" });
  const target = settlementStatus(
    inv.status,
    totalFils,
    s.paidFils + s.creditedFils + s.appliedFils
  );
  if (target === inv.status) return inv;
  const row = await transitionRow<Invoice>(
    tx,
    invoices,
    invoiceId,
    inv.status,
    target,
    {},
    {
      machine: invoiceMachine,
    }
  );
  return row ?? inv;
}

// ─── Revenue recognition ────────────────────────────────────────────────────

export interface RevenueBucket {
  role: RevenueAccountRole;
  costCenterId: string | null;
  /** X5 (J1 L1): an explicit income account for the bucket (service revenue); else by role. */
  accountId: string | null;
  netFils: number;
}

/** A sales line's posting hints: cost centre and, for a standard-rated service, its account. */
export interface RevenueLineHint {
  costCenterId?: string | null;
  revenueAccountId?: string | null;
}

export function revenueBuckets(totals: SalesDocumentTotals, lines: RevenueLineHint[]) {
  const map = new Map<string, RevenueBucket>();
  totals.lines.forEach((l, i) => {
    const role = l.classification.revenueAccountRole;
    const cc = lines[i]?.costCenterId ?? null;
    // Only standard-rated lines move to the service revenue account: the zero-rated / exempt /
    // out-of-scope accounts carry the VAT treatment the VAT-to-GL reconciliation relies on.
    const accountId = role === "standard_sales" ? (lines[i]?.revenueAccountId ?? null) : null;
    const key = `${role}|${cc ?? ""}|${accountId ?? ""}`;
    const b = map.get(key) ?? { role, costCenterId: cc, accountId, netFils: 0 };
    b.netFils += l.netFils;
    map.set(key, b);
  });
  return [...map.values()].filter((b) => b.netFils > 0);
}

/**
 * Service products and unlinked service lines default to active Service Revenue (4020).
 * An explicit income account takes precedence, while goods use the chart sales default.
 */
export async function revenueLineHints(
  tx: LedgerTx,
  companyId: string,
  lines: Array<{
    costCenterId?: string | null;
    productId?: string | null;
    revenueAccountId?: string | null;
  }>
): Promise<RevenueLineHint[]> {
  // E3 (J1-r3): a line that names its income account posts there, when that is still one of the
  // company's active income accounts; otherwise the item-type rule below applies.
  const chosenIds = [...new Set(lines.map((l) => l.revenueAccountId).filter(Boolean) as string[])];
  const chosen = new Set<string>();
  if (chosenIds.length > 0) {
    const rows: Array<{ id: string }> = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(
        and(
          eq(accounts.companyId, companyId),
          inArray(accounts.id, chosenIds),
          eq(accounts.type, "income"),
          eq(accounts.isActive, true),
          eq(accounts.isArchived, false)
        )
      );
    for (const r of rows) chosen.add(r.id);
  }
  const explicit = (l: { revenueAccountId?: string | null }) =>
    l.revenueAccountId && chosen.has(l.revenueAccountId) ? l.revenueAccountId : null;
  const productIds = [...new Set(lines.map((l) => l.productId).filter(Boolean) as string[])];
  const products: Array<{ id: string; productType: string | null }> = productIds.length
    ? await tx
        .select({ id: products_.id, productType: products_.productType })
        .from(products_)
        .where(and(eq(products_.companyId, companyId), inArray(products_.id, productIds)))
    : [];
  const services = new Set(products.filter((p) => p.productType === "service").map((p) => p.id));
  let serviceAccount: string | null = null;
  const isService = (line: { productId?: string | null }) =>
    !line.productId || services.has(line.productId);
  if (lines.some((line) => !explicit(line) && isService(line))) {
    const [row]: Array<{ id: string }> = await tx
      .select({ id: accounts.id })
      .from(accounts)
      .where(
        and(
          eq(accounts.companyId, companyId),
          eq(accounts.code, SALES_CODES.REVENUE_ALT),
          eq(accounts.type, "income"),
          eq(accounts.isActive, true),
          eq(accounts.isArchived, false)
        )
      );
    serviceAccount = row?.id ?? null;
  }
  return lines.map((l) => ({
    costCenterId: l.costCenterId ?? null,
    revenueAccountId: explicit(l) ?? (isService(l) ? serviceAccount : null),
  }));
}

/** Build the issue entry lines for an invoice or debit note (pure given accounts). */
export function buildRevenueLines(args: {
  invoice: Pick<Invoice, "number" | "customerName" | "currency">;
  rate: string;
  totals: SalesDocumentTotals;
  lines: RevenueLineHint[];
  accounts: SalesAccounts;
  /** The company's functional currency (W5-C). */
  baseCurrency: string;
}): PostJournalLineInput[] {
  const { invoice, rate, totals, accounts: acc, baseCurrency } = args;
  const foreign = isForeign(invoice, baseCurrency);
  const cur = documentCurrency(invoice.currency, baseCurrency);
  const fx = (docFils: number, side: "debit" | "credit") =>
    foreign
      ? {
          foreignCurrency: cur,
          exchangeRate: rate,
          ...(side === "debit"
            ? { foreignDebit: fromFils(docFils) }
            : { foreignCredit: fromFils(docFils) }),
        }
      : {};

  const out: PostJournalLineInput[] = [];
  let creditBase = 0;
  for (const b of revenueBuckets(totals, args.lines)) {
    const base = toBase(b.netFils, rate);
    if (base <= 0) continue;
    creditBase += base;
    out.push({
      accountId: b.accountId ?? acc.revenue[b.role],
      creditFils: base,
      costCenterId: b.costCenterId,
      ...journalLine(roleLineKey(b.role), { ref: invoice.number }),
      ...fx(b.netFils, "credit"),
    });
  }
  if (totals.vatFils > 0) {
    if (!acc.vatOutput) throw new DomainError("VAT_ACCOUNT_MISSING", 422);
    const base = toBase(totals.vatFils, rate);
    creditBase += base;
    out.push({
      accountId: acc.vatOutput,
      creditFils: base,
      systemVat: true,
      ...journalLine("vatOutput", { ref: invoice.number }),
      ...fx(totals.vatFils, "credit"),
    });
  }
  out.unshift({
    accountId: acc.ar,
    debitFils: creditBase,
    controlLeg: "receivables",
    ...(foreign
      ? journalLine("invoiceReceivableFx", {
          ref: invoice.number,
          party: invoice.customerName,
          currency: cur,
          amount: fromFils(totals.totalFils),
          rate,
        })
      : journalLine("invoiceReceivable", { ref: invoice.number, party: invoice.customerName })),
    ...fx(totals.totalFils, "debit"),
  });
  return out;
}

function roleLineKey(role: RevenueAccountRole): JournalLineKey {
  switch (role) {
    case "zero_rated_sales":
      return "zeroRatedSales";
    case "exempt_sales":
      return "exemptSales";
    case "out_of_scope_revenue":
      return "outOfScopeRevenue";
    default:
      return "salesRevenue";
  }
}

/** Post the revenue entry for an invoice (or debit note) inside `tx`. Idempotent. */
async function postRevenueInTx(tx: LedgerTx, invoice: Invoice, userId: string): Promise<boolean> {
  const lines = await tx.select().from(invoiceLines).where(eq(invoiceLines.invoiceId, invoice.id));
  const totals = totalsForStoredDocument(invoice, lines);
  if (totals.totalFils <= 0) {
    throw new DomainError(
      "INVOICE_HAS_NO_VALUE",
      422,
      undefined,
      "Invoice has no value to recognise"
    );
  }
  const roles = new Set(totals.lines.map((l) => l.classification.revenueAccountRole));
  const acc = await resolveSalesAccounts(tx, invoice.companyId, {
    roles,
    vat: totals.vatFils > 0,
  });
  const baseCurrency = await loadBaseCurrency(invoice.companyId, tx);
  const rate = invoiceRate(invoice, baseCurrency);
  const journalLinesIn = buildRevenueLines({
    invoice,
    rate,
    totals,
    lines: await revenueLineHints(tx, invoice.companyId, lines),
    accounts: acc,
    baseCurrency,
  });
  // Lock order: products (id order), then the journal-number lock inside postJournal. A stocktake
  // holds product locks while it asks for that journal lock, so the reverse order deadlocks.
  const bundles =
    invoice.invoiceType !== "debit_note"
      ? await lockSalesProductsHook(tx, invoice.companyId, lines)
      : undefined;
  const docMemoKey = invoice.invoiceType === "debit_note" ? "debitNote" : "salesInvoice";
  const { replayed, entry } = await postJournal(
    {
      companyId: invoice.companyId,
      date: dateOnly(invoice.date),
      ...journalMemo(docMemoKey, { ref: invoice.number, party: invoice.customerName }),
      status: "posted",
      source: "invoice",
      sourceId: invoice.id,
      idempotencyKey: `invoice:${invoice.id}:revenue`,
      allowFutureDate: true,
      lines: journalLinesIn,
    },
    { actorId: userId, tx }
  );
  if (!replayed && invoice.invoiceType === "debit_note" && invoice.originalInvoiceId) {
    // D2 (N5): a debit note on a disposal invoice adjusts the disposal result, not revenue.
    await inventoryHook("fixedAssets.onDisposalInvoiceDebited", tx, {
      companyId: invoice.companyId,
      originalInvoiceId: invoice.originalInvoiceId,
      debitNoteId: invoice.id,
      debitNoteNumber: invoice.number,
      entryId: entry.id,
      date: dateOnly(invoice.date),
      userId,
    });
  }
  if (!replayed)
    await inventoryHook("inventory.onInvoiceIssued", tx, { invoice, lines, userId, bundles });
  return !replayed;
}

async function hasPostedRevenue(tx: LedgerTx, companyId: string, invoiceId: string) {
  const res = await tx.execute(sql`
    SELECT 1 FROM journal_entries
     WHERE company_id = ${companyId} AND source = 'invoice' AND source_id = ${invoiceId}
       AND status = 'posted' AND entry_kind <> 'reversal' LIMIT 1`);
  return (((res as { rows?: unknown[] }).rows ?? res) as unknown[]).length > 0;
}

/**
 * Issue a draft invoice or debit note: draft -> sent|posted and the revenue
 * entry, in ONE transaction under the invoice's document lock. Parallel calls
 * post exactly once; the losers see the issued state (no-op).
 */
/**
 * FTA rule (X6a): only a VAT-registered supplier may charge VAT, and its tax invoice must show
 * its own TRN. A company without a TRN is treated as not VAT registered whatever its filing
 * frequency setting: issuing any document that charges VAT above zero is refused, with a
 * pointer to the company settings. Zero-rated / out-of-scope documents ("Invoice") are fine.
 * Only the issue path checks this; invoices already issued keep their data.
 */
export async function assertSupplierTrnForTaxInvoice(
  tx: LedgerTx,
  inv: Pick<Invoice, "companyId" | "vatAmount">
): Promise<void> {
  if (!(Number(inv.vatAmount) > 0)) return;
  const [co] = await tx
    .select({ trn: companies.trnVatNumber })
    .from(companies)
    .where(eq(companies.id, inv.companyId));
  if (!co) return;
  if (!(co.trn ?? "").trim()) {
    throw new DomainError(
      "SUPPLIER_TRN_REQUIRED",
      422,
      { settingsPath: "/company-profile", fields: { trnVatNumber: ["Company TRN is required"] } },
      "Your company has no Tax Registration Number (TRN), so it cannot charge VAT. Set the VAT on each line to 0% (out of scope), or add your 15-digit TRN in Company settings before issuing a tax invoice with VAT."
    );
  }
}

export async function issueInvoice(
  invoiceId: string,
  companyId: string,
  userId: string,
  target: "sent" | "posted" = "sent"
): Promise<IssueResult> {
  const result = await withDocumentLock(invoiceId, LOCK_NS.INVOICE_POSTING, (tx) =>
    issueLocked(tx, invoiceId, companyId, userId, target)
  );
  // C2 growth ledger: the first issued real invoice is first-eligible-action evidence. Recorded
  // after the issue transaction commits so growth can never roll back or fail an issue. The key is
  // per company, so only the first issued invoice ever creates the event. Non-production companies
  // never activate (the ledger checks growth_company_classifications). Imported opening invoices do
  // not pass through here. Cash-sale issue (issueInvoiceInTx) is hooked in its committing route.
  if (!result.alreadyIssued && result.invoice.invoiceType !== "credit_note") {
    await recordFirstActionSafe({
      companyId,
      source: "invoice_issued",
      sourceRef: invoiceId,
      occurredAt: result.invoice.issuedAt ?? new Date(),
      actor: userId,
    });
  }
  return result;
}

/**
 * WQ1 (cash sale): issue a draft inside the caller's ledger transaction, under the same document
 * lock, so the invoice, its revenue entry and its payment commit together or not at all.
 */
export async function issueInvoiceInTx(
  tx: LedgerTx,
  invoiceId: string,
  companyId: string,
  userId: string,
  target: "sent" | "posted" = "sent"
): Promise<IssueResult> {
  await lockDocumentInTx(tx, invoiceId, LOCK_NS.INVOICE_POSTING);
  return issueLocked(tx, invoiceId, companyId, userId, target);
}

/** Sources that count as an official (Art 69) rate: the CBUAE or FTA table rows and the peg. */
const OFFICIAL_RATE_SOURCES_AT_ISSUE: readonly string[] = ["cbuae", "fta", "peg"];

/**
 * UAE VAT Law Art 69: a foreign-currency supply is converted to AED at the CBUAE rate at the tax
 * point. At issue (the last moment the draft rate can change) an AED-base sale or debit note
 * therefore takes the official system rate at the tax point as its booked rate, so the journal,
 * VAT 201 and the e-invoice XML all use it. A company's own manual rate row never overrides it.
 * With no official rate, or one older than the proximity window, the draft's typed rate stands
 * (the usual NO_EXCHANGE_RATE check in postRevenueInTx still refuses a non-positive one).
 * Runs under the invoice document lock in the issue transaction; replays never reach it.
 */
export interface IssueResult {
  invoice: Invoice;
  posted: boolean;
  alreadyIssued: boolean;
  /** Set when issue replaced the draft's typed rate with the official tax-point rate. */
  rateOverride?: IssueRateOverride | null;
}

const SENT_EINVOICE_STATUSES: ReadonlySet<string> = new Set([
  "queued",
  "submitted",
  "accepted",
  "cleared",
  "reported",
]);

export interface IssueRateOverride {
  from: number;
  to: number;
  source: string;
  rateDate: string;
}

async function applyTaxPointRateAtIssue(
  tx: LedgerTx,
  inv: Invoice
): Promise<IssueRateOverride | null> {
  if (inv.invoiceType === "credit_note") return null;
  const baseCurrency = await loadBaseCurrency(inv.companyId, tx);
  const currency = documentCurrency(inv.currency, baseCurrency);
  if (baseCurrency !== "AED" || currency === "AED") return null;
  const [point] = await tx
    .select({ taxPoint: sql<string>`(${sql.raw(salesTaxPointSql("invoices"))})::text` })
    .from(invoices)
    .where(and(eq(invoices.companyId, inv.companyId), eq(invoices.id, inv.id)));
  if (!point?.taxPoint) return null;
  let official: RateResult;
  try {
    official = await resolve<FxGetRate>("fx.getRate")(
      inv.companyId,
      currency,
      "AED",
      point.taxPoint,
      {
        tx,
        officialOnly: true,
      }
    );
  } catch (err) {
    if (err instanceof DomainError && err.code === "NO_EXCHANGE_RATE") return null;
    throw err;
  }
  if (official.stale || official.scope !== "system") return null;
  if (!OFFICIAL_RATE_SOURCES_AT_ISSUE.includes(official.source)) return null;
  if (Number(official.rateText) === Number(inv.exchangeRate)) return null;
  // Defence in depth: a document that already went to the provider must never have its XML cleared
  // under it. Drafts cannot reach these states today; this refuses (rolling the issue back) if a
  // future path lets them.
  const einvoiceDoc = await getEInvoiceDocument(inv.companyId, inv.id, tx);
  if (
    SENT_EINVOICE_STATUSES.has(inv.einvoiceStatus ?? "") ||
    einvoiceDoc?.providerMessageId ||
    (einvoiceDoc?.attempts ?? 0) > 0
  ) {
    throw new DomainError(
      "EINVOICE_ALREADY_SUBMITTED",
      409,
      { invoiceId: inv.id, einvoiceStatus: inv.einvoiceStatus ?? null },
      "This invoice's e-invoice was already submitted; the rate at issue cannot change its XML"
    );
  }
  const totalFils = toFils(inv.total, { rounding: "halfUp" });
  await tx
    .update(invoices)
    .set({
      exchangeRate: Number(official.rateText),
      baseCurrencyAmount: Number(fromFils(mulRate(totalFils, official.rateText))),
    })
    .where(and(eq(invoices.companyId, inv.companyId), eq(invoices.id, inv.id)));
  // A draft may already hold generated e-invoice XML at the typed rate. It is stale now: clear it
  // (same fields and document reset as the cash-sale buyer remediation) so it is regenerated at
  // the booked rate, and so a credit note never reuses it as the original's recorded rate.
  if (
    inv.einvoiceXml ||
    inv.einvoiceHash ||
    (inv.einvoiceStatus ?? "not_generated") !== "not_generated"
  ) {
    await tx
      .update(invoices)
      .set({ einvoiceXml: null, einvoiceHash: null, einvoiceStatus: "not_generated" })
      .where(and(eq(invoices.companyId, inv.companyId), eq(invoices.id, inv.id)));
    if (einvoiceDoc) {
      await upsertEInvoiceDocument(
        inv.companyId,
        inv.id,
        {
          xmlHash: null,
          validation: null,
          validatedAt: null,
          deliveryStatus: null,
          reportingStatus: null,
          reportBy: null,
        },
        tx
      );
    }
  }
  return {
    from: Number(inv.exchangeRate),
    to: Number(official.rateText),
    source: official.source,
    rateDate: official.date,
  };
}

async function issueLocked(
  tx: LedgerTx,
  invoiceId: string,
  companyId: string,
  userId: string,
  target: "sent" | "posted"
): Promise<IssueResult> {
  {
    const inv = await lockInvoice(tx, invoiceId, companyId);
    if (inv.status !== "draft") {
      if (isIssuedStatus(inv.status)) return { invoice: inv, posted: false, alreadyIssued: true };
      throw new DomainError("INVALID_TRANSITION", 422, { from: inv.status, to: target });
    }
    if (inv.invoiceType === "credit_note") {
      throw new DomainError(
        "USE_CREDIT_NOTE_ISSUE",
        422,
        undefined,
        "Issue credit notes through /api/credit-notes/:id/issue"
      );
    }
    await assertSupplierTrnForTaxInvoice(tx, inv);
    const rateOverride = await applyTaxPointRateAtIssue(tx, inv);
    const row = await transitionRow<Invoice>(
      tx,
      invoices,
      invoiceId,
      "draft",
      target,
      { issuedAt: new Date() },
      { machine: invoiceMachine }
    );
    if (!row) return { invoice: inv, posted: false, alreadyIssued: true };
    const posted = (await hasPostedRevenue(tx, companyId, invoiceId))
      ? false
      : await postRevenueInTx(tx, row, userId);
    return { invoice: row, posted, alreadyIssued: false, rateOverride };
  }
}

/**
 * REPAIR path: an issued invoice with no revenue entry (legacy data, chart
 * seeded after issue) gets one now. Returns true when an entry was created.
 */
export async function postInvoiceRevenueJournal(
  invoice: Pick<Invoice, "id" | "companyId">,
  userId: string
): Promise<boolean> {
  return withDocumentLock(invoice.id, LOCK_NS.INVOICE_POSTING, async (tx) => {
    const inv = await lockInvoice(tx, invoice.id, invoice.companyId);
    if (await hasPostedRevenue(tx, inv.companyId, inv.id)) return false;
    return postRevenueInTx(tx, inv, userId);
  });
}

// ─── Void ───────────────────────────────────────────────────────────────────

/**
 * Void (or cancel) an invoice: mirror-reverse every posted revenue entry via
 * the kernel (dated on the original date when its period is open), then move
 * the status. Refused when payments, credit notes or applied credits exist.
 */
export async function voidInvoice(
  invoiceId: string,
  companyId: string,
  userId: string,
  target: "void" | "cancelled",
  reason?: string,
  opts: { freeNumber?: boolean } = {}
): Promise<{ invoice: Invoice; reversedEntryIds: string[] }> {
  let renamed: { from: string; to: string } | null = null;
  const result = await withDocumentLock(invoiceId, LOCK_NS.INVOICE_POSTING, async (tx) => {
    const inv = await lockInvoice(tx, invoiceId, companyId);
    if (inv.status === target) {
      // Already void (for example by hand before the batch was reversed): the number is still
      // held, so a reversal that frees numbers must still release it.
      if (opts.freeNumber && !inv.number.includes(" [reversed ")) {
        const next = `${inv.number} [reversed ${invoiceId.slice(0, 8)}]`;
        await tx
          .update(invoices)
          .set({ number: next })
          .where(and(eq(invoices.id, invoiceId), eq(invoices.companyId, companyId)));
        renamed = { from: inv.number, to: next };
        return { invoice: { ...inv, number: next }, reversedEntryIds: [] };
      }
      return { invoice: inv, reversedEntryIds: [] };
    }
    await assertNoOutstandingEInvoiceHandoff(companyId, invoiceId, tx);
    await assertNoDeliveredEInvoice(tx, companyId, "invoice", invoiceId);
    // B1 (NH3): the invoice that billed an asset disposal carries the disposal's receivable and
    // VAT; voiding it alone would leave the disposal moving proceeds that were never invoiced.
    const disposal = await tx.execute(sql`
      SELECT id FROM fixed_assets
       WHERE company_id = ${companyId} AND disposal_invoice_id = ${invoiceId}
         AND status = 'disposed' LIMIT 1`);
    if ((((disposal as { rows?: unknown[] }).rows ?? disposal) as unknown[]).length > 0) {
      throw new DomainError(
        "INVOICE_BILLS_ASSET_DISPOSAL",
        409,
        { invoiceId },
        "This invoice bills a fixed-asset disposal. Issue a credit note for a price change; the disposal itself stays in the fixed-asset register."
      );
    }
    if (!invoiceMachine.can(inv.status, target)) {
      throw new DomainError(
        "INVALID_TRANSITION",
        422,
        { from: inv.status, to: target },
        `Invalid invoice status transition: ${inv.status} → ${target}`
      );
    }
    const s = await invoiceSettlement(tx, invoiceId);
    if (s.paidFils > 0) {
      throw new DomainError(
        "PAID_INVOICE_CANNOT_VOID",
        409,
        undefined,
        "This invoice has recorded payments and cannot be voided directly. Issue a credit note (and a refund if cash was received) so the cash already collected is properly accounted for."
      );
    }
    if (s.creditedFils > 0 || s.appliedFils > 0) {
      throw new DomainError(
        "INVOICE_HAS_CREDITS",
        409,
        undefined,
        "This invoice has credit notes or applied customer credits. Void those first, or credit the remaining balance instead of voiding."
      );
    }
    // Products before any journal-number lock (see postRevenueInTx).
    await inventoryHook("inventory.lockDocumentProducts", tx, {
      companyId,
      sourceType: "invoice",
      sourceId: invoiceId,
    });
    const reversals = await reverseBySource(
      companyId,
      "invoice",
      invoiceId,
      { void: true, reason: reason ?? `Invoice ${target}` },
      { actorId: userId, tx }
    );
    if (inv.invoiceType === "debit_note") {
      // D2 (N5): voiding a debit note on a disposal invoice restores the disposal result.
      await inventoryHook("fixedAssets.onDisposalCreditVoided", tx, {
        companyId,
        originalInvoiceId: inv.originalInvoiceId ?? null,
        creditNoteId: invoiceId,
        userId,
      });
    }
    await inventoryHook("inventory.onInvoiceVoided", tx, {
      companyId,
      invoiceId,
      number: inv.number,
      userId,
      reason,
    });
    const row = await transitionRow<Invoice>(
      tx,
      invoices,
      invoiceId,
      inv.status,
      target,
      {},
      {
        machine: invoiceMachine,
      }
    );
    if (!row) throw new DomainError("INVOICE_STATE_CHANGED", 409);
    log.info({ invoiceId, reversals: reversals.length }, "Invoice voided via kernel mirror");
    // B3 (migration reversal): a voided invoice keeps its number (unique per company); free it,
    // in the same transaction as the void, so the real number can be imported again. The original
    // number stays readable inside the new one.
    if (opts.freeNumber && !row.number.includes(" [reversed ")) {
      const next = `${row.number} [reversed ${invoiceId.slice(0, 8)}]`;
      await tx
        .update(invoices)
        .set({ number: next })
        .where(and(eq(invoices.id, invoiceId), eq(invoices.companyId, companyId)));
      renamed = { from: row.number, to: next };
      row.number = next;
    }
    return { invoice: row, reversedEntryIds: reversals.map((r) => r.reversal.id) };
  });
  if (renamed) {
    const { from, to } = renamed as { from: string; to: string };
    // Dynamic import: audit.service imports storage, whose sales module imports this file; a
    // static edge makes a cycle that esbuild cannot order around top-level await in server/db.ts.
    const { recordAudit } = await import("./audit.service");
    await recordAudit({
      userId,
      companyId,
      action: "invoice.number_freed",
      entityType: "invoice",
      entityId: invoiceId,
      before: { number: from },
      after: { number: to },
    });
  }
  return result;
}

// ─── Credit notes ───────────────────────────────────────────────────────────

export interface OriginalLeg {
  accountId: string;
  costCenterId: string | null;
  kind: "ar" | "vat" | "revenue";
  role: RevenueAccountRole | null;
  /**
   * Other roles this leg also carries. A standard-rated line whose income account is a reserved
   * split account (for example 4060) posts there although its VAT treatment is standard, so a
   * credit for that line must match the leg the invoice actually posted, not the VAT rate's role.
   */
  altRoles?: RevenueAccountRole[];
  /**
   * Roles the leg may carry when the invoice also has real lines of the account's own role, so
   * the leg is shared. Used only when no leg matches by role or altRoles.
   */
  sharedRoles?: RevenueAccountRole[];
  /** Remaining creditable base fils on this leg (original minus prior credits). */
  remainingBase: number;
  remainingForeign: number;
  /**
   * CN-SHARED: true on a reserved-account leg of an invoice that also has standard-rated lines.
   * Such a leg may hold standard and its own supply type, and each type has its own capacity (see
   * `legAvailable`), so a bucket only draws revenue of its own type and the result does not depend
   * on the order of the credit lines.
   */
  splits?: boolean;
  /**
   * CN-SHARED: on a splitting leg, what is still left of the leg's own supply type (original
   * revenue of that type on the leg, less earlier credits of that type). The standard share of
   * the leg is `remaining - reserved`. Base fils, and document-currency fils for a foreign invoice.
   */
  reservedBase?: number;
  reservedForeign?: number;
}

/**
 * What `bucket` may still draw on `leg`, in base or document-currency fils. On a splitting leg each
 * supply type has its own capacity: a bucket of the leg's own role gets the own-type share left
 * (`reserved`, at most the remainder), and any other unnamed bucket (the standard fallback) gets the
 * remainder less that share. A bucket that names the account, and every other leg, may use the
 * whole remainder. Capacities of different types do not depend on each other, so the split of a
 * credit note over the legs is the same whatever order its lines are in.
 */
function legAvailable(leg: OriginalLeg, bucket: RevenueBucket, unit: "base" | "foreign"): number {
  const remaining = unit === "base" ? leg.remainingBase : leg.remainingForeign;
  if (!leg.splits || bucket.accountId !== null) return remaining;
  const reserved = (unit === "base" ? leg.reservedBase : leg.reservedForeign) ?? 0;
  return leg.role === bucket.role
    ? Math.min(remaining, reserved)
    : Math.max(0, remaining - reserved);
}

/**
 * CN-SHARED: a bucket of the leg's own role that draws on a splitting leg uses up that much of the
 * leg's own-type share; standard draws leave it alone (they only take `remaining - reserved`).
 */
function spendReserve(leg: OriginalLeg, bucket: RevenueBucket, base: number, foreign: number) {
  if (!leg.splits || bucket.accountId !== null || leg.role !== bucket.role) return;
  if (leg.reservedBase) leg.reservedBase = Math.max(0, leg.reservedBase - base);
  if (leg.reservedForeign) leg.reservedForeign = Math.max(0, leg.reservedForeign - foreign);
}

/**
 * Convert the credited document amount once per revenue role, then place that base
 * on the named centres. A centre may absorb more than one rounding fil when the
 * others are already at their remaining base, so the role total stays intact.
 * Fils that still cannot be placed are piled onto a centre that has base left, and
 * the caller's balance check rejects the credit. A centre with no base left keeps
 * zero so its document-currency residual can still be cleared.
 */
export function creditBucketBaseAmounts(
  buckets: RevenueBucket[],
  legs: OriginalLeg[],
  rate: string
) {
  const rounded = new Map<RevenueBucket, number>();
  const FxDecimal = Decimal.clone({ precision: 40 });
  const fxRate = new FxDecimal(rate).toDecimalPlaces(RATE_DECIMALS, Decimal.ROUND_HALF_UP);
  for (const role of new Set(buckets.map((b) => b.role))) {
    const group = buckets.filter((b) => b.role === role);
    const roleBase = toBase(sumFils(group.map((b) => b.netFils)), rate);
    const parts = group.map((bucket) => {
      const exact = fxRate.times(bucket.netFils);
      const floor = exact.floor();
      const available =
        bucket.costCenterId === null
          ? Number.POSITIVE_INFINITY
          : sumFils(
              legsForBucket(
                legs,
                bucket,
                (l) => l.costCenterId === bucket.costCenterId && l.remainingBase > 0
              ).map((l) => Math.max(0, legAvailable(l, bucket, "base")))
            );
      return {
        bucket,
        base: Math.min(floor.toNumber(), available),
        fraction: exact.minus(floor),
        available,
        added: 0,
      };
    });
    let remainder = roleBase - sumFils(parts.map((p) => p.base));
    while (remainder > 0) {
      let best = -1;
      for (let i = 0; i < parts.length; i++) {
        const part = parts[i];
        if (part.base >= part.available) continue;
        if (best < 0) {
          best = i;
          continue;
        }
        const chosen = parts[best];
        const cmp = part.fraction.comparedTo(chosen.fraction);
        if (
          cmp > 0 ||
          (cmp === 0 && (part.added < chosen.added || (part.added === chosen.added && i < best)))
        ) {
          best = i;
        }
      }
      if (best < 0) break;
      parts[best].base++;
      parts[best].added++;
      remainder--;
    }
    // Base that still cannot be placed must fail the centre check. A centre with no
    // base left keeps a zero allocation so its document-currency residual can post.
    if (remainder > 0) {
      const sink = parts.find((part) => part.available > 0);
      if (sink) sink.base += remainder;
    }
    for (const { bucket, base } of parts) rounded.set(bucket, base);
  }
  return rounded;
}

// The code-to-role map lives in shared/vat-classification.ts; re-exported for existing callers.
export { revenueRoleForCode };

/** A credit bucket of `role` may draw on `leg` when the leg carries that role. */
function legCarriesRole(leg: OriginalLeg, role: RevenueAccountRole): boolean {
  return leg.role === role || (leg.altRoles?.includes(role) ?? false);
}

/**
 * Legs a credit bucket may draw on. A line that names its income account matches that account's
 * leg first; otherwise legs whose own role is the bucket's role, then legs that merely carry the
 * role (altRoles), then shared legs. This keeps a credit for the default-account line off a
 * sibling line posted to a reserved split account such as 4060, and the reverse.
 */
function legsForBucket(
  legs: OriginalLeg[],
  bucket: RevenueBucket,
  usable: (leg: OriginalLeg) => boolean
): OriginalLeg[] {
  return tiersForBucket(legs, bucket, usable).flat();
}

/**
 * The same legs as `legsForBucket`, grouped by tier in draw order. CN-SPILL: a named bucket has
 * one tier (its account, no spill). An unnamed bucket draws on the primary tier first and spills
 * to the next tier (altRoles) only once the earlier tier is exhausted. Shared legs are the
 * fallback only when there is no earlier tier at all. The caps in `creditTaxBalances` bound each
 * supply type's total on the invoice, and `legAvailable` bounds what a fallback bucket may draw on a
 * shared leg to that leg's own revenue of the bucket's supply type (CN-SHARED).
 */
function tiersForBucket(
  legs: OriginalLeg[],
  bucket: RevenueBucket,
  usable: (leg: OriginalLeg) => boolean
): OriginalLeg[][] {
  const role = bucket.role;
  // CN-ACCT: a credit line that names an account draws on that account's leg only; it never
  // falls back to another leg, so a mismatch is refused rather than credited to the wrong account.
  if (bucket.accountId) {
    const named = legs.filter((l) => l.accountId === bucket.accountId && usable(l));
    return named.length ? [named] : [];
  }
  const own = [
    legs.filter((l) => l.role === role && usable(l)),
    legs.filter((l) => l.role !== role && legCarriesRole(l, role) && usable(l)),
  ].filter((tier) => tier.length > 0);
  // A shared leg also holds revenue of its own role (for example zero-rated sales on 4060). It is
  // only the fallback when no earlier tier exists (the pre-spill rule); a bucket never spills into
  // it from an earlier tier. What a bucket may draw there is capped by `legAvailable`, so it never
  // takes the leg's zero-rated, exempt or out-of-scope share.
  if (own.length) return own;
  const shared = legs.filter((l) => l.sharedRoles?.includes(role) && usable(l));
  return shared.length ? [shared] : [];
}

/**
 * Split `amount` over the tiers in order: each tier takes up to its capacity (sum of `capacity`,
 * which callers make bucket-aware through `legAvailable`),
 * shared pro rata inside the tier, and the rest spills to the next tier. Returns one amount per
 * leg in the flattened tier order. Amounts beyond the total capacity are put on the last tier
 * so the caller's capacity check sees the shortfall.
 */
function fillTiers(
  tiers: OriginalLeg[][],
  amount: number,
  capacity: (leg: OriginalLeg) => number
): number[] {
  const weights = tiers.map((tier) => tier.map((l) => Math.max(0, capacity(l))));
  const caps = weights.map((w) => sumFils(w));
  // Any shortfall lands on the last tier that has capacity, so the caller's capacity check sees it.
  let overflowTier = caps.length - 1;
  for (let t = caps.length - 1; t >= 0; t--) {
    if (caps[t] > 0) {
      overflowTier = t;
      break;
    }
  }
  const parts: number[] = [];
  let left = amount;
  tiers.forEach((tier, t) => {
    const take = t === overflowTier ? left : Math.min(left, caps[t]);
    if (take <= 0) {
      parts.push(...tier.map(() => 0));
      return;
    }
    // Never call allocate with all-zero weights.
    parts.push(...allocate(take, caps[t] > 0 ? weights[t] : tier.map(() => 1)));
    left -= take;
  });
  return parts;
}

async function originalLegs(
  tx: LedgerTx,
  original: Invoice,
  acc: { ar: string; vat: string | null },
  rate: string,
  foreign: boolean
): Promise<OriginalLeg[]> {
  // Original revenue entry(ies) of the invoice (non-reversal, still posted).
  const res = await tx.execute(sql`
    SELECT jl.account_id, jl.cost_center_id, a.code, a.is_system_account,
           SUM(jl.debit)::text AS debit, SUM(jl.credit)::text AS credit,
           SUM(COALESCE(jl.foreign_debit, 0))::text AS fdebit,
           SUM(COALESCE(jl.foreign_credit, 0))::text AS fcredit
      FROM journal_lines jl
      JOIN journal_entries je ON je.id = jl.entry_id
      JOIN accounts a ON a.id = jl.account_id
     WHERE je.company_id = ${original.companyId} AND je.source = 'invoice'
       AND je.source_id = ${original.id} AND je.status = 'posted'
       AND je.entry_kind <> 'reversal' AND je.reversed_by_entry_id IS NULL
     GROUP BY jl.account_id, jl.cost_center_id, a.code, a.is_system_account`);
  const rows = ((res as { rows?: unknown[] }).rows ?? res) as Array<Record<string, string | null>>;
  if (!rows.length) {
    throw new DomainError(
      "INVOICE_NOT_POSTED",
      409,
      undefined,
      "The invoice has no posted revenue entry to credit. Issue it first."
    );
  }
  // Prior credit notes on this invoice: their debits per (account, cost centre).
  const prior = await tx.execute(sql`
    SELECT jl.account_id, jl.cost_center_id,
           SUM(jl.debit)::text AS debit, SUM(jl.credit)::text AS credit,
           SUM(COALESCE(jl.foreign_debit, 0))::text AS fdebit,
           SUM(COALESCE(jl.foreign_credit, 0))::text AS fcredit
      FROM journal_lines jl
      JOIN journal_entries je ON je.id = jl.entry_id
      JOIN invoices cn ON cn.id = je.source_id
     WHERE je.company_id = ${original.companyId} AND je.source = 'invoice'
       AND cn.original_invoice_id = ${original.id} AND cn.invoice_type = 'credit_note'
       AND je.status = 'posted' AND je.entry_kind <> 'reversal' AND je.reversed_by_entry_id IS NULL
     GROUP BY jl.account_id, jl.cost_center_id`);
  const priorRows = ((prior as { rows?: unknown[] }).rows ?? prior) as Array<
    Record<string, string | null>
  >;
  const key = (a: string | null, c: string | null) => `${a}|${c ?? ""}`;
  const priorMap = new Map(priorRows.map((r) => [key(r.account_id, r.cost_center_id), r]));
  const f = (v: string | null | undefined) => toFils(v ?? "0", { rounding: "halfUp" });
  // Only a standard-rated line can be posted to another role's account (the override in
  // revenueBuckets), so when the invoice has standard-rated lines, a reserved-account leg may also
  // be the leg a standard credit line belongs to.
  const originalLines = await tx
    .select()
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceId, original.id));
  const classRoles = new Set(
    totalsForStoredDocument(original, originalLines).lines.map(
      (l) => l.classification.revenueAccountRole
    )
  );
  const hasStandardLines = classRoles.has("standard_sales");
  const reserves = hasStandardLines
    ? await ownTypeReserves(tx, original, originalLines, rows, rate, foreign)
    : new Map<string, { base: number; foreign: number }>();
  return rows.map((r) => {
    const p = priorMap.get(key(r.account_id, r.cost_center_id));
    const isAr = r.account_id === acc.ar;
    const isVat = !isAr && r.account_id === acc.vat;
    // Original revenue/VAT legs are credits; prior credit notes debit them.
    const remainingBase = isAr
      ? f(r.debit) - f(r.credit) - (f(p?.credit) - f(p?.debit))
      : f(r.credit) - f(r.debit) - (f(p?.debit) - f(p?.credit));
    const remainingForeign = isAr
      ? f(r.fdebit) - f(r.fcredit) - (f(p?.fcredit) - f(p?.fdebit))
      : f(r.fcredit) - f(r.fdebit) - (f(p?.fdebit) - f(p?.fcredit));
    const role =
      isAr || isVat
        ? null
        : revenueRoleForCode(String(r.code), (r.is_system_account as unknown) === true);
    const nonStandard = role !== null && role !== "standard_sales";
    return {
      accountId: String(r.account_id),
      costCenterId: r.cost_center_id ?? null,
      kind: isAr ? "ar" : isVat ? "vat" : "revenue",
      role,
      altRoles:
        nonStandard && hasStandardLines && !classRoles.has(role) ? ["standard_sales"] : undefined,
      sharedRoles:
        nonStandard && hasStandardLines && classRoles.has(role) ? ["standard_sales"] : undefined,
      remainingBase,
      remainingForeign,
      splits: nonStandard && hasStandardLines ? true : undefined,
      reservedBase: reserves.get(key(r.account_id, r.cost_center_id))?.base ?? 0,
      reservedForeign: reserves.get(key(r.account_id, r.cost_center_id))?.foreign ?? 0,
    };
  });
}

/**
 * CN-SHARED: for each reserved-account leg of an invoice that also has standard-rated lines, how
 * much of the leg is still its own supply type's (zero-rated on 4060, exempt on 4070, ...): the
 * original revenue of the type posted to the leg (line classification x account x cost centre, the
 * same buckets the invoice posted) less what earlier credits of the type took from it.
 *
 * What earlier credits took is read from their posted journal lines on the leg (exact, base and
 * document currency) when the credit note has no standard-rated line, because then every debit on
 * the type's accounts is the type's. A credit note that mixes standard and own-type lines cannot be
 * split from the journal alone, so it is rebuilt from its stored lines: the role total converted
 * once (as posting does) and placed on the leg of the line's cost centre. That is exact when the role
 * has a single leg. With several legs, a credit line without a cost centre may have been spread over
 * them, so only the smallest consumption that is certain is counted (the reserve is never
 * understated, so a standard credit is never refused for it, but it can be refused late, at the
 * final-credit stage, only by a few fils or in the documented no-cost-centre case).
 */
async function ownTypeReserves(
  tx: LedgerTx,
  original: Invoice,
  originalLines: InvoiceLine[],
  legRows: Array<Record<string, string | null>>,
  rate: string,
  foreign: boolean
): Promise<Map<string, { base: number; foreign: number }>> {
  const out = new Map<string, { base: number; foreign: number }>();
  const key = (a: string | null, c: string | null) => `${a}|${c ?? ""}`;
  const originalBuckets = revenueBuckets(
    totalsForStoredDocument(original, originalLines),
    originalLines
  ).filter((b) => b.role !== "standard_sales");
  const roleLegs = legRows
    .map((r) => ({
      r,
      role: revenueRoleForCode(String(r.code), (r.is_system_account as unknown) === true),
    }))
    .filter(({ role }) => role !== "standard_sales");
  if (!originalBuckets.length || !roleLegs.length) return out;
  const roleByAccount = new Map(roleLegs.map(({ r, role }) => [String(r.account_id), role]));

  // Debits the earlier credit notes of this invoice posted on the own-type accounts, per credit note.
  const accountIds = [...roleByAccount.keys()];
  const posted = await tx.execute(sql`
    SELECT cn.id AS cn_id, jl.account_id, jl.cost_center_id,
           SUM(jl.debit - jl.credit)::text AS base,
           SUM(COALESCE(jl.foreign_debit, 0) - COALESCE(jl.foreign_credit, 0))::text AS fbase
      FROM journal_lines jl
      JOIN journal_entries je ON je.id = jl.entry_id
      JOIN invoices cn ON cn.id = je.source_id
     WHERE je.company_id = ${original.companyId} AND je.source = 'invoice'
       AND cn.original_invoice_id = ${original.id} AND cn.invoice_type = 'credit_note'
       AND je.status = 'posted' AND je.entry_kind <> 'reversal' AND je.reversed_by_entry_id IS NULL
       AND jl.account_id IN (${sql.join(
         accountIds.map((id) => sql`${id}`),
         sql`, `
       )})
     GROUP BY cn.id, jl.account_id, jl.cost_center_id`);
  const postedRows = ((posted as { rows?: unknown[] }).rows ?? posted) as Array<
    Record<string, string | null>
  >;
  const ids = [...new Set(postedRows.map((r) => String(r.cn_id)))];

  type Spent = { net: number; base: number };
  const add = (m: Map<string, Spent>, k: string, net: number, base: number) => {
    const cur = m.get(k) ?? { net: 0, base: 0 };
    cur.net += net;
    cur.base += base;
    m.set(k, cur);
  };
  // Exact consumption per leg, and rebuilt consumption per role by cost centre / with no centre.
  const exact = new Map<string, Spent>();
  const rebuiltCc = new Map<string, Map<string, Spent>>();
  const rebuiltNoCc = new Map<string, Spent>();
  if (ids.length) {
    const docs: Invoice[] = await tx.select().from(invoices).where(inArray(invoices.id, ids));
    const allLines: InvoiceLine[] = await tx
      .select()
      .from(invoiceLines)
      .where(inArray(invoiceLines.invoiceId, ids));
    for (const doc of docs) {
      const lines = allLines.filter((l) => l.invoiceId === doc.id);
      const totals = totalsForStoredDocument(doc, lines);
      const mine = postedRows.filter((r) => String(r.cn_id) === doc.id);
      const hasStandard = totals.lines.some(
        (l) => l.classification.revenueAccountRole === "standard_sales"
      );
      if (!hasStandard) {
        for (const r of mine) {
          const base = toFils(r.base ?? "0", { rounding: "halfUp" });
          add(
            exact,
            key(r.account_id, r.cost_center_id),
            foreign ? toFils(r.fbase ?? "0", { rounding: "halfUp" }) : base,
            base
          );
        }
        continue;
      }
      // Mixed credit note: rebuild the own-type roles from its stored lines.
      const parts = new Map<string, Map<string, number>>();
      totals.lines.forEach((line, i) => {
        const role = line.classification.revenueAccountRole;
        if (role === "standard_sales") return;
        const storedNet = lines[i].netAmount;
        const net =
          storedNet == null ? line.netFils : Math.abs(toFils(storedNet, { rounding: "halfUp" }));
        const roleParts = parts.get(role) ?? new Map<string, number>();
        const cc = lines[i].costCenterId ?? "";
        roleParts.set(cc, (roleParts.get(cc) ?? 0) + net);
        parts.set(role, roleParts);
      });
      for (const [role, roleParts] of parts) {
        const total = sumFils([...roleParts.values()]);
        const totalBase = toBase(total, rate);
        const legsOfRole = roleLegs.filter((l) => l.role === role);
        if (legsOfRole.length === 1) {
          const r = legsOfRole[0].r;
          add(exact, key(r.account_id, r.cost_center_id), total, totalBase);
          continue;
        }
        for (const [cc, net] of roleParts) {
          const base = total > 0 ? Math.round((totalBase * net) / total) : 0;
          if (cc) {
            const m = rebuiltCc.get(role) ?? new Map<string, Spent>();
            add(m, cc, net, base);
            rebuiltCc.set(role, m);
          } else add(rebuiltNoCc, role, net, base);
        }
      }
    }
  }

  for (const role of new Set(roleLegs.map((l) => l.role))) {
    const sameRole = roleLegs.filter((l) => l.role === role);
    const ccSpent = rebuiltCc.get(role) ?? new Map<string, Spent>();
    const noCc = rebuiltNoCc.get(role) ?? { net: 0, base: 0 };
    const perLeg = sameRole.map(({ r }) => {
      const cc = r.cost_center_id ?? null;
      const mine = originalBuckets.filter((b) => b.role === role && b.costCenterId === cc);
      const orig = sumFils(mine.map((b) => b.netFils));
      const origBase = sumFils(mine.map((b) => toBase(b.netFils, rate)));
      const ex = exact.get(key(r.account_id, r.cost_center_id)) ?? { net: 0, base: 0 };
      const room = Math.max(0, orig - ex.net);
      const spentCc = cc ? ccSpent.get(cc) : undefined;
      const definite = spentCc ? Math.min(room, spentCc.net) : 0;
      const definiteBase =
        spentCc && spentCc.net > 0 ? Math.round((spentCc.base * definite) / spentCc.net) : 0;
      return { r, orig, origBase, ex, room, definite, definiteBase };
    });
    for (const leg of perLeg) {
      if (leg.orig <= 0) continue;
      const others = sumFils(
        perLeg.filter((o) => o !== leg).map((o) => Math.max(0, o.room - o.definite))
      );
      const consumedNoCc = Math.min(leg.room - leg.definite, Math.max(0, noCc.net - others));
      const noCcBase = noCc.net > 0 ? Math.round((noCc.base * consumedNoCc) / noCc.net) : 0;
      const consumed = leg.ex.net + leg.definite + consumedNoCc;
      const consumedBase = leg.ex.base + leg.definiteBase + noCcBase;
      out.set(key(leg.r.account_id, leg.r.cost_center_id), {
        base: Math.max(0, leg.origBase - consumedBase),
        foreign: Math.max(0, leg.orig - consumed),
      });
    }
  }
  return out;
}

export interface CreditNoteResult {
  creditNote: Invoice;
  journalEntryId: string;
  customerCreditId: string | null;
  customerCreditFils: number;
  capped: boolean;
}

/**
 * Post an issued credit note's entry, mirroring the original invoice legs.
 * `mode: "remaining"` credits exactly what is left on every original leg.
 */
async function postCreditNoteInTx(args: {
  tx: LedgerTx;
  original: Invoice;
  creditNote: Invoice;
  totals: SalesDocumentTotals;
  lines: Array<{ costCenterId?: string | null }>;
  mode: "lines" | "remaining";
  creditDocFils: number;
  userId: string;
}): Promise<{
  entryId: string;
  customerCreditId: string | null;
  customerCreditFils: number;
  /** AED amount posted (negative), stored on the credit note. */
  baseCurrencyAmount: number;
}> {
  const { tx, original, creditNote, totals, mode, userId, creditDocFils } = args;
  const companyId = original.companyId;
  const baseCurrency = await loadBaseCurrency(companyId, tx);
  const rate = invoiceRate(original, baseCurrency);
  const foreign = isForeign(original, baseCurrency);
  const cur = documentCurrency(original.currency, baseCurrency);
  const arId = await getArAccount(tx, companyId);
  const [vatRow] = await tx
    .select({ id: accounts.id })
    .from(accounts)
    .where(
      and(
        eq(accounts.companyId, companyId),
        eq(accounts.code, SALES_CODES.VAT_OUTPUT),
        eq(accounts.isVatAccount, true)
      )
    );
  const legs = await originalLegs(
    tx,
    original,
    { ar: arId, vat: vatRow?.id ?? null },
    rate,
    foreign
  );
  const revenueLegs = legs.filter((l) => l.kind === "revenue");
  const vatLeg = legs.find((l) => l.kind === "vat");

  type Debit = { leg: OriginalLeg; base: number; foreign: number };
  const debits: Debit[] = [];
  // Reserve named centres first and validate them even when mirroring the final balance.
  // Named centres first, then buckets that name an income account, so an unnamed bucket cannot
  // use up a named account's leg and make the result depend on line order.
  const buckets = revenueBuckets(totals, args.lines).sort(
    (a, b) =>
      Number(b.costCenterId !== null) - Number(a.costCenterId !== null) ||
      Number(b.accountId !== null) - Number(a.accountId !== null)
  );
  // CN-ACCT: a final credit (remaining mode) mirrors every posted leg, so the split the lines
  // state is not what gets posted. When any line names an account, first replay the split as a
  // lines-mode allocation on copies of the legs (same tiers, named buckets first, every bucket
  // including unnamed ones) and refuse with the same 409/422 if it would not fit. After that
  // passes, each named account's mirrored amount is at least its stored named total (an unnamed
  // line may spill into the same account), and the mirror also clears the fil-level residue
  // (rounding or FX). Capacity is checked in
  // document currency for a foreign invoice (exact), or in base for an AED one.
  if (mode === "remaining" && buckets.some((b) => b.accountId)) {
    const sim = revenueLegs.map((l) => ({ ...l }));
    for (const bucket of buckets) {
      const { role, netFils: docFils, costCenterId } = bucket;
      const rawUnit = (l: OriginalLeg) => (foreign ? l.remainingForeign : l.remainingBase);
      // CN-SHARED: what this bucket may draw (a shared leg's own-type reserve is not its to take).
      const unit = (l: OriginalLeg) => legAvailable(l, bucket, foreign ? "foreign" : "base");
      const usable = (leg: OriginalLeg) =>
        rawUnit(leg) > 0 && (costCenterId === null || leg.costCenterId === costCenterId);
      const tiers = tiersForBucket(sim, bucket, usable);
      const legsFor = tiers.flat();
      if (!legsFor.length) {
        throw new DomainError(
          "CREDIT_LINE_NOT_ON_INVOICE",
          422,
          { role, costCenterId },
          `The invoice has no ${role.replace(/_/g, " ")} revenue left to credit at the requested cost centre.`
        );
      }
      const available = sumFils(legsFor.map(unit));
      if (docFils > available) {
        throw new DomainError(
          "CREDIT_EXCEEDS_REMAINING",
          409,
          { role, requested: fromFils(docFils), remaining: fromFils(available) },
          "Credit amount exceeds the remaining creditable revenue on the invoice."
        );
      }
      const parts = fillTiers(tiers, docFils, unit);
      legsFor.forEach((leg, i) => {
        if (foreign) leg.remainingForeign -= parts[i];
        else leg.remainingBase -= parts[i];
        spendReserve(leg, bucket, foreign ? 0 : parts[i], foreign ? parts[i] : 0);
      });
    }
  }
  const baseAmounts = mode === "lines" ? creditBucketBaseAmounts(buckets, revenueLegs, rate) : null;
  for (const bucket of buckets) {
    const { role, netFils: docFils, costCenterId } = bucket;
    if (mode === "remaining" && costCenterId === null) continue;
    const base = baseAmounts?.get(bucket) ?? docFils;
    // A final reversal mirrors the posted base amounts, including FX rounding residuals.
    // A centre whose base is already consumed can still owe document currency.
    const useForeignBalance = foreign && (mode === "remaining" || base === 0);
    const usable = (leg: OriginalLeg) =>
      (leg.remainingBase > 0 || (foreign && leg.remainingForeign > 0)) &&
      (costCenterId === null || leg.costCenterId === costCenterId);
    const tiers = tiersForBucket(revenueLegs, bucket, usable);
    const roleLegs = tiers.flat();
    if (!roleLegs.length) {
      throw new DomainError(
        "CREDIT_LINE_NOT_ON_INVOICE",
        422,
        { role, costCenterId },
        `The invoice has no ${role.replace(/_/g, " ")} revenue left to credit at the requested cost centre.`
      );
    }
    const requested = useForeignBalance ? docFils : base;
    const remaining = sumFils(
      roleLegs.map((leg) => legAvailable(leg, bucket, useForeignBalance ? "foreign" : "base"))
    );
    if (requested > remaining) {
      throw new DomainError(
        "CREDIT_EXCEEDS_REMAINING",
        409,
        { role, requested: fromFils(requested), remaining: fromFils(remaining) },
        "Credit amount exceeds the remaining creditable revenue on the invoice."
      );
    }
    // CN-SPILL: on a foreign invoice the document-currency amount must fit the bucket's legs too.
    if (foreign && mode !== "remaining") {
      const docRemaining = sumFils(
        roleLegs.map((leg) => Math.max(0, legAvailable(leg, bucket, "foreign")))
      );
      if (docFils > docRemaining) {
        throw new DomainError(
          "CREDIT_EXCEEDS_REMAINING",
          409,
          { role, requested: fromFils(docFils), remaining: fromFils(docRemaining) },
          "Credit amount exceeds the remaining creditable revenue on the invoice."
        );
      }
    }
    if (mode === "remaining") continue;

    const baseParts = fillTiers(tiers, base, (l) =>
      legAvailable(l, bucket, base === 0 ? "foreign" : "base")
    );
    const docParts = fillTiers(tiers, docFils, (l) =>
      legAvailable(l, bucket, foreign ? "foreign" : "base")
    );
    roleLegs.forEach((leg, i) => {
      if (baseParts[i] > 0 || (foreign && docParts[i] > 0)) {
        debits.push({ leg, base: baseParts[i], foreign: docParts[i] });
        leg.remainingBase -= baseParts[i];
        if (foreign) leg.remainingForeign -= docParts[i];
        spendReserve(leg, bucket, baseParts[i], foreign ? docParts[i] : 0);
      }
    });
  }
  if (mode === "remaining") {
    for (const leg of [...revenueLegs, ...(vatLeg ? [vatLeg] : [])]) {
      if (leg.remainingBase > 0 || (foreign && leg.remainingBase === 0 && leg.remainingForeign > 0))
        debits.push({ leg, base: leg.remainingBase, foreign: leg.remainingForeign });
    }
  } else if (totals.vatFils > 0) {
    const base = toBase(totals.vatFils, rate);
    if (!vatLeg || base <= 0 || base > vatLeg.remainingBase) {
      throw new DomainError("CREDIT_EXCEEDS_REMAINING", 409, { leg: "vat" });
    }
    debits.push({ leg: vatLeg, base, foreign: totals.vatFils });
  }
  if (!debits.length) throw new DomainError("FULLY_CREDITED", 409);

  const debitBase = sumFils(debits.map((d) => d.base));

  // Split the receivable side: what the invoice still owes is reduced; any
  // excess (invoice already paid) becomes a customer credit liability.
  // invoiceSettlement already counts this credit note (issued in this tx).
  const s = await invoiceSettlement(tx, original.id);
  const totalFils = toFils(original.total, { rounding: "halfUp" });
  const openBeforeFils = Math.max(
    0,
    totalFils - s.paidFils - s.appliedFils - (s.creditedFils - creditDocFils)
  );
  const arDocFils = Math.min(openBeforeFils, creditDocFils);
  const excessDocFils = creditDocFils - arDocFils;
  let arBase = excessDocFils === 0 ? debitBase : Math.min(debitBase, toBase(arDocFils, rate));
  const excessBase = debitBase - arBase;
  // T-500: on a foreign invoice the A/R credit is capped at (and on a full clearance equals) the
  // ledger residual, like a payment (T-483); the difference lands on realised FX so the entry
  // still balances and 1040 never goes below the document it carries.
  let cnFxDiff = 0;
  if (foreign && arDocFils > 0) {
    const { residualAed, priorSettlements } = await loadInvoiceArResidual(tx, {
      companyId,
      invoiceId: original.id,
      receivableAccountId: arId,
    });
    const capped = capApplyArBaseFils({
      arBaseFils: arBase,
      residualFils: residualAed == null ? null : Math.round(residualAed * 100),
      settlesInFull: arDocFils === openBeforeFils,
      priorSettlements,
    });
    cnFxDiff = arBase - capped;
    arBase = capped;
  }

  const fx = (docFils: number, side: "debit" | "credit") =>
    foreign
      ? {
          foreignCurrency: cur,
          exchangeRate: rate,
          ...(side === "debit"
            ? { foreignDebit: fromFils(docFils) }
            : { foreignCredit: fromFils(docFils) }),
        }
      : {};
  const jl: PostJournalLineInput[] = debits.map((d) => ({
    accountId: d.leg.accountId,
    debitFils: d.base,
    costCenterId: d.leg.costCenterId,
    ...(d.leg.kind === "vat" ? { systemVat: true } : {}),
    ...journalLine(d.leg.kind === "vat" ? "reverseVat" : "reverseRevenue", {
      ref: creditNote.number,
    }),
    ...(foreign && d.foreign > 0 ? fx(d.foreign, "debit") : {}),
  }));
  if (arBase > 0 || (foreign && arDocFils > 0)) {
    jl.push({
      accountId: arId,
      creditFils: arBase,
      controlLeg: "receivables",
      ...journalLine("reduceReceivable", { ref: creditNote.number }),
      ...(foreign && arDocFils > 0 ? fx(arDocFils, "credit") : {}),
    });
  }
  if (cnFxDiff !== 0) {
    const fxAcc = await getFxAccounts(tx, companyId);
    jl.push(
      cnFxDiff > 0
        ? { accountId: fxAcc.gain, creditFils: cnFxDiff, ...journalLine("realisedFxGain", {}) }
        : { accountId: fxAcc.loss, debitFils: -cnFxDiff, ...journalLine("realisedFxLoss", {}) }
    );
  }
  let customerCreditId: string | null = null;
  let liabilityId: string | null = null;
  if (excessBase > 0 || (foreign && excessDocFils > 0)) {
    liabilityId = await getCustomerCreditAccount(tx, companyId);
    jl.push({
      accountId: liabilityId,
      creditFils: excessBase,
      ...journalLine("customerCreditLine", { ref: creditNote.number }),
      ...(foreign && excessDocFils > 0 ? fx(excessDocFils, "credit") : {}),
    });
  }

  const { entry } = await postJournal(
    {
      companyId,
      date: dateOnly(creditNote.date),
      ...journalMemo(mode === "remaining" ? "creditNoteReversal" : "creditNotePartial", {
        ref: creditNote.number,
        invoice: original.number,
      }),
      status: "posted",
      source: "invoice",
      sourceId: creditNote.id,
      idempotencyKey: `credit_note:${creditNote.id}:post`,
      allowFutureDate: true,
      allowForeignOnlyLines: foreign,
      lines: jl,
    },
    { actorId: userId, tx }
  );
  // F07: the stored AED amount is what the journal posted (sum of the rounded legs), not the
  // document total converted once, so the credit-note header ties to the ledger to the fil.
  await tx
    .update(invoices)
    .set({ baseCurrencyAmount: -Number(fromFils(debitBase)) })
    .where(eq(invoices.id, creditNote.id));

  if (excessDocFils > 0 && liabilityId) {
    const [credit] = await tx
      .insert(customerCredits)
      .values({
        companyId,
        contactId: original.contactId ?? null,
        customerName: original.customerName,
        sourceType: "credit_note",
        sourceId: creditNote.id,
        invoiceId: original.id,
        currency: cur,
        exchangeRate: Number(rate),
        liabilityAccountId: liabilityId,
        amount: Number(fromFils(excessDocFils)),
        remaining: Number(fromFils(excessDocFils)),
        status: "open",
        createdBy: userId,
      })
      .returning({ id: customerCredits.id });
    customerCreditId = credit.id;
  }
  return {
    entryId: entry.id,
    customerCreditId,
    customerCreditFils: excessDocFils,
    baseCurrencyAmount: -Number(fromFils(debitBase)),
  };
}

export interface CreditNoteLineInput {
  description: string;
  quantity: number;
  unitPriceFils: number;
  vatRate: number;
  vatSupplyType: SupplyType;
  discountType?: string | null;
  discountValue?: number | null;
  productId?: string | null;
  costCenterId?: string | null;
  /**
   * CN-ACCT: the income account of the invoice line being credited (a standard-rated line the
   * GL override or a service default posted to a non-default account). It must be an income
   * account of this company that the original invoice posted to. Only standard-rated lines honour
   * it when posting (invoices also ignore it when posting on other supply types, but store it;
   * aligning the stored value is a follow-up); it is validated for any line but stored as null
   * on zero-rated, exempt and out-of-scope credit lines. A credit with no lines (the full remaining balance) mirrors the posted
   * legs and leaves the stored account null by design.
   */
  revenueAccountId?: string | null;
  marginScheme?: boolean | null;
  /** Margin-scheme purchase cost (major units, document currency). */
  marginPurchaseCost?: number | null;
}

/**
 * Create AND issue a credit note against an invoice in one transaction under
 * the invoice's lock. Omitted lines = credit the remaining balance exactly.
 */
export async function createAndIssueCreditNote(args: {
  invoiceId: string;
  companyId: string;
  userId: string;
  lines?: CreditNoteLineInput[];
  /** S1: product lines return to stock (default) or are written off (false). */
  restock?: boolean;
  date?: string;
  reason?: string;
}): Promise<CreditNoteResult> {
  return withDocumentLock(args.invoiceId, LOCK_NS.INVOICE_POSTING, async (tx) => {
    const original = await lockInvoice(tx, args.invoiceId, args.companyId);
    assertCreditable(original);
    const draft = await insertCreditNoteDocument(tx, original, args);
    return issueCreditNoteLocked(tx, original, draft.creditNote, draft.mode, args.userId);
  });
}

function assertCreditable(original: Invoice) {
  if (original.invoiceType === "credit_note") {
    throw new DomainError(
      "CN_OF_CN",
      400,
      undefined,
      "Cannot create a credit note of a credit note."
    );
  }
  if (!isIssuedStatus(original.status)) {
    throw new DomainError(
      "INVOICE_NOT_ISSUED",
      409,
      { status: original.status },
      "Only an issued invoice can be credited."
    );
  }
}

/**
 * F07/F06: a credit note without an explicit date takes the Dubai business date, not the UTC
 * date (between 20:00 and 24:00 UTC the two differ, which dated the entry a day early and
 * could land it in a locked period).
 */
export function creditNoteDate(date?: string | null): Date {
  return new Date(`${date || todayDubai()}T00:00:00.000Z`);
}

/**
 * CN-ACCT: a credit line's income account must belong to the company (another tenant's account
 * is a 404) and be an income account. Whether the invoice posted to it is checked when the
 * credit is posted (CREDIT_LINE_NOT_ON_INVOICE), so an archived account the invoice used stays valid.
 */
async function assertCreditRevenueAccounts(
  tx: LedgerTx,
  companyId: string,
  lines: Array<{ revenueAccountId?: string | null }>
) {
  const ids = [...new Set(lines.map((l) => l.revenueAccountId).filter(Boolean) as string[])];
  if (!ids.length) return;
  const rows: Array<{ id: string; type: string }> = await tx
    .select({ id: accounts.id, type: accounts.type })
    .from(accounts)
    .where(and(eq(accounts.companyId, companyId), inArray(accounts.id, ids)));
  const byId = new Map(rows.map((r) => [r.id, r.type]));
  for (const id of ids) {
    const type = byId.get(id);
    if (type === undefined) {
      throw new DomainError("ACCOUNT_NOT_FOUND", 404, { revenueAccountId: id });
    }
    if (type !== "income") {
      throw new DomainError(
        "REVENUE_ACCOUNT_INVALID",
        422,
        { fields: { revenueAccountId: ["Choose an income account"] } },
        "Choose an income account for the line"
      );
    }
  }
}

/**
 * The whole-invoice discount a credit by lines carries (none when the invoice has none). A credit
 * takes its share of the invoice discount: the invoice's percentage on the credited amount, or the
 * discount amount pro-rata to the credited base. A credit that uses up everything still to be
 * credited takes exactly the discount still unallocated, so the credits add up to the invoice to
 * the fil (the last one takes the rounding). A credit never takes more than what is left; credits
 * issued before the discount was carried took none, so the last credit absorbs their share.
 */
async function creditDocumentDiscount(
  tx: LedgerTx,
  original: Invoice,
  originalLines: InvoiceLine[],
  undiscounted: SalesDocumentTotals
): Promise<{
  discountType?: "amount" | "percent";
  discountValue?: number;
  final?: boolean;
}> {
  if (!original.discountType) return {};
  const base = (t: SalesDocumentTotals) => t.grossFils - t.lineDiscountFils;
  const origTotals = totalsForStoredDocument(original, originalLines);
  const origDiscount = origTotals.documentDiscountFils;
  const origBase = base(origTotals);
  if (origDiscount <= 0 || origBase <= 0) return {};
  const prior = await tx
    .select({ document: invoices, line: invoiceLines })
    .from(invoices)
    .leftJoin(invoiceLines, eq(invoiceLines.invoiceId, invoices.id))
    .where(
      and(
        eq(invoices.companyId, original.companyId),
        eq(invoices.originalInvoiceId, original.id),
        eq(invoices.invoiceType, "credit_note"),
        sql`${invoices.status} NOT IN ('void', 'cancelled', 'draft')`
      )
    );
  const byDocument = new Map<string, { document: Invoice; lines: InvoiceLine[] }>();
  for (const { document, line } of prior) {
    const entry = byDocument.get(document.id) ?? { document, lines: [] };
    if (line) entry.lines.push(line);
    byDocument.set(document.id, entry);
  }
  let priorBase = 0;
  let priorDiscount = 0;
  for (const { document, lines } of byDocument.values()) {
    const t = totalsForStoredDocument(document, lines);
    priorBase += base(t);
    priorDiscount += t.documentDiscountFils;
  }
  const leftBase = origBase - priorBase;
  const leftDiscount = Math.max(0, origDiscount - priorDiscount);
  const creditBase = base(undiscounted);
  if (creditBase >= leftBase) {
    return { discountType: "amount", discountValue: Number(fromFils(leftDiscount)), final: true };
  }
  const share =
    original.discountType === "percent"
      ? Math.round((creditBase * Number(original.discountValue)) / 100)
      : Math.round((origDiscount * creditBase) / origBase);
  const capped = Math.min(share, leftDiscount);
  return capped === share && original.discountType === "percent"
    ? { discountType: "percent", discountValue: Number(original.discountValue) }
    : { discountType: "amount", discountValue: Number(fromFils(capped)) };
}

/**
 * The credit that uses up everything still to be credited takes the rounding fils: each tax
 * treatment's net and the VAT are set to exactly what the invoice still has, so the credits add
 * up to the invoice to the fil. Only a difference of rounding size is absorbed (a few fils); a
 * larger one is left for the remaining-amount checks to refuse. Margin lines keep their own rule.
 */
async function settleFinalCreditRounding(
  tx: LedgerTx,
  original: Invoice,
  originalLines: InvoiceLine[],
  totals: SalesDocumentTotals
): Promise<SalesDocumentTotals> {
  const { balances, vatFils } = await creditTaxBalances(tx, original, originalLines);
  const lines = totals.lines.map((l) => ({ ...l }));
  const keyOf = (l: SalesDocumentTotals["lines"][number]) =>
    `${l.classification.supplyType}:${l.marginFils !== null}`;
  for (const balance of balances) {
    if (balance.margin !== null) continue;
    const key = `${balance.supply.supplyType}:false`;
    const group = lines.filter((l) => keyOf(l) === key);
    if (!group.length) continue;
    const diff = balance.net - sumFils(group.map((l) => l.netFils));
    if (diff === 0 || Math.abs(diff) > group.length + 1) continue;
    const target = group.reduce((a, b) => (b.netFils > a.netFils ? b : a));
    if (target.netFils + diff < 0) continue;
    target.netFils += diff;
    target.documentDiscountFils -= diff;
    target.vatFils = Math.round(Number((target.netFils * target.vatRate).toFixed(6)));
  }
  const ordinary = lines.find((l) => l.vatRate > 0 && l.marginFils === null);
  const vatDiff = vatFils - sumFils(lines.map((l) => l.vatFils));
  if (ordinary && vatDiff !== 0 && Math.abs(vatDiff) <= lines.length + 1)
    ordinary.vatFils += vatDiff;
  return sumSalesLines(lines);
}

/** Insert a credit-note document (status draft) with its lines. */
export async function insertCreditNoteDocument(
  tx: LedgerTx,
  original: Invoice,
  args: {
    companyId: string;
    lines?: CreditNoteLineInput[];
    date?: string;
    reason?: string;
    restock?: boolean;
  }
): Promise<{ creditNote: Invoice; mode: "lines" | "remaining" }> {
  const originalLines: InvoiceLine[] = await tx
    .select()
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceId, original.id));
  let mode: "lines" | "remaining" = "lines";
  let docLines: Array<
    Omit<CreditNoteLineInput, "unitPriceFils"> & {
      unitPrice: number;
      documentDiscountAmount?: InvoiceLine["documentDiscountAmount"];
    }
  >;
  let header: Partial<Invoice> = {};
  let totals: SalesDocumentTotals;
  if (args.lines && args.lines.length) {
    const totalsInput = args.lines.map((l) => ({
      ...l,
      marginCostFils: l.marginScheme
        ? toFils(Math.abs(Number(l.marginPurchaseCost ?? 0)), { rounding: "halfUp" })
        : null,
    }));
    // A whole-invoice discount is carried onto the credit by the same rule that applied it to the
    // invoice (computeSalesDocument allocates it pro-rata over the credited lines).
    const discount = await creditDocumentDiscount(
      tx,
      original,
      originalLines,
      computeSalesDocument(totalsInput, { resolve: false })
    );
    totals = computeSalesDocument(totalsInput, {
      resolve: false,
      discountType: discount.discountType,
      discountValue: discount.discountValue,
    });
    if (discount.final)
      totals = await settleFinalCreditRounding(tx, original, originalLines, totals);
    header = discount.discountType
      ? { discountType: discount.discountType, discountValue: Number(discount.discountValue) }
      : {};
    docLines = args.lines.map((l, i) => ({
      ...l,
      unitPrice: Number(fromFils(l.unitPriceFils)),
      ...(discount.discountType
        ? { documentDiscountAmount: Number(fromFils(totals.lines[i].documentDiscountFils)) }
        : {}),
    }));
  } else {
    mode = "remaining";
    const s = await invoiceSettlement(tx, original.id);
    const totalFils = toFils(original.total, { rounding: "halfUp" });
    if (s.creditedFils >= totalFils) {
      throw new DomainError(
        "FULLY_CREDITED",
        409,
        undefined,
        "This invoice has already been fully credited."
      );
    }
    if (s.creditedFils === 0) {
      // Mirror the invoice exactly (same lines, same document discount).
      docLines = originalLines.map((l) => ({
        description: l.description,
        quantity: Math.abs(Number(l.quantity)),
        unitPrice: Number(l.unitPrice),
        vatRate: Number(l.vatRate),
        vatSupplyType: (l.vatSupplyType ?? "standard_rated") as SupplyType,
        discountType: l.discountType,
        discountValue: l.discountValue,
        documentDiscountAmount: l.documentDiscountAmount,
        productId: l.productId,
        costCenterId: l.costCenterId,
        marginScheme: l.marginScheme,
        marginPurchaseCost: l.marginPurchaseCost,
      }));
      header = { discountType: original.discountType, discountValue: original.discountValue };
      totals = totalsForStoredDocument(original, originalLines);
    } else {
      const remainingTotal = totalFils - s.creditedFils;
      const remaining = await remainingCreditLines(tx, original, originalLines);
      if (remaining.subtotalFils + remaining.vatFils !== remainingTotal) {
        throw new DomainError(
          "CREDIT_TOTAL_MISMATCH",
          409,
          undefined,
          "The remaining invoice balance does not match its net and VAT amounts."
        );
      }
      docLines = remaining.lines;
      header = { source: REMAINING_CREDIT_SOURCE };
      const computed = computeSalesDocument(docLines.map(storedLineToTotalsInput));
      totals = {
        ...computed,
        lines: computed.lines.map((line, i) => ({ ...line, netFils: remaining.lines[i].netFils })),
        subtotalFils: remaining.subtotalFils,
        vatFils: remaining.vatFils,
        totalFils: remainingTotal,
      };
    }
  }
  await assertCreditRevenueAccounts(tx, args.companyId, docLines);
  const date = creditNoteDate(args.date);
  const number = await allocateInvoiceNumber(args.companyId, "credit_note", date, tx);
  const rate = invoiceRate(original, await loadBaseCurrency(args.companyId, tx));
  const [creditNote] = await tx
    .insert(invoices)
    .values({
      companyId: args.companyId,
      number,
      customerName: original.customerName,
      customerTrn: original.customerTrn,
      customerAddress: original.customerAddress,
      contactId: original.contactId,
      date,
      currency: original.currency,
      exchangeRate: Number(rate),
      baseCurrencyAmount: -Number(fromFils(toBase(totals.totalFils, rate))),
      subtotal: -Number(fromFils(totals.subtotalFils)),
      vatAmount: -Number(fromFils(totals.vatFils)),
      total: -Number(fromFils(totals.totalFils)),
      discountAmount: Number(fromFils(totals.discountFils)),
      discountType: header.discountType ?? null,
      discountValue: header.discountValue ?? null,
      status: "draft",
      invoiceType: "credit_note",
      originalInvoiceId: original.id,
      source: header.source,
      reverseCharge: original.reverseCharge,
      placeOfSupplyEmirate: original.placeOfSupplyEmirate,
      einvoiceTransaction: parseEInvoiceTransaction(original.einvoiceTransaction),
      notes: args.reason ?? null,
      restock: args.restock ?? null,
    })
    .returning();
  for (let i = 0; i < docLines.length; i++) {
    const l = docLines[i];
    await tx.insert(invoiceLines).values({
      invoiceId: creditNote.id,
      description: `[Credit] ${l.description}`,
      quantity: -Math.abs(Number(l.quantity)),
      unitPrice: l.unitPrice,
      vatRate: l.vatRate,
      vatSupplyType: l.vatSupplyType,
      discountType: l.discountType ?? null,
      discountValue: l.discountValue ?? null,
      discountAmount: totals.lines[i] ? Number(fromFils(totals.lines[i].lineDiscountFils)) : 0,
      documentDiscountAmount: l.documentDiscountAmount ?? null,
      netAmount: totals.lines[i] ? -Number(fromFils(totals.lines[i].netFils)) : null,
      productId: l.productId ?? null,
      costCenterId: l.costCenterId ?? null,
      // Only a standard-rated line posts to a named account (see revenueBuckets), so any other
      // line stores null and the credit note never shows an account it did not post to.
      revenueAccountId:
        totals.lines[i]?.classification.revenueAccountRole === "standard_sales"
          ? (l.revenueAccountId ?? null)
          : null,
      marginScheme: l.marginScheme ?? false,
      marginPurchaseCost: l.marginScheme ? (l.marginPurchaseCost ?? null) : null,
    });
  }
  return { creditNote, mode };
}

async function creditTaxBalances(
  tx: LedgerTx,
  original: Invoice,
  originalLines: InvoiceLine[],
  candidate?: { document: Invoice; lines: InvoiceLine[] }
) {
  const prior = await tx
    .select({ document: invoices, line: invoiceLines })
    .from(invoices)
    .leftJoin(invoiceLines, eq(invoiceLines.invoiceId, invoices.id))
    .where(
      and(
        eq(invoices.companyId, original.companyId),
        eq(invoices.originalInvoiceId, original.id),
        eq(invoices.invoiceType, "credit_note"),
        sql`${invoices.status} NOT IN ('void', 'cancelled', 'draft')`
      )
    );
  const documents = new Map<string, { document: Invoice; lines: InvoiceLine[] }>();
  for (const { document, line } of prior) {
    const previous = documents.get(document.id);
    if (!previous) documents.set(document.id, { document, lines: line ? [line] : [] });
    else if (line) previous.lines.push(line);
  }
  type TaxBalance = {
    supply: SalesDocumentTotals["lines"][number]["classification"];
    net: number;
    margin: number | null;
    vat: number;
  };
  const balances = new Map<string, TaxBalance>();
  function add(document: Invoice, lines: InvoiceLine[], sign: number, checkTreatmentVat = false) {
    const totals = totalsForStoredDocument(document, lines);
    const treatments = new Map<string, TaxBalance>();
    totals.lines.forEach((line, i) => {
      const key = `${line.classification.supplyType}:${line.marginFils !== null}`;
      const treatment = treatments.get(key) ?? {
        supply: line.classification,
        net: 0,
        margin: line.marginFils === null ? null : 0,
        vat: 0,
      };
      const storedNet = lines[i].netAmount;
      treatment.net +=
        storedNet == null ? line.netFils : Math.abs(toFils(storedNet, { rounding: "halfUp" }));
      if (treatment.margin !== null) treatment.margin += line.marginFils ?? 0;
      treatment.vat += line.vatFils;
      treatments.set(key, treatment);
    });

    // Legacy documents rounded ordinary VAT at document level and margin VAT per line.
    // Attribute the difference from the printed total to ordinary VAT on each document.
    const ordinary = [...treatments.values()].find(
      ({ supply, margin }) => supply.chargedVatRate > 0 && margin === null
    );
    if (ordinary)
      ordinary.vat += totals.vatFils - sumFils(totals.lines.map((line) => line.vatFils));

    for (const [key, treatment] of treatments) {
      const balance = balances.get(key) ?? {
        supply: treatment.supply,
        net: 0,
        margin: treatment.margin === null ? null : 0,
        vat: 0,
      };
      balance.net += sign * treatment.net;
      if (balance.margin !== null) balance.margin += sign * (treatment.margin ?? 0);
      balance.vat += sign * treatment.vat;
      if (checkTreatmentVat && treatment.vat > 0 && balance.vat < 0) {
        throw new DomainError(
          "CREDIT_EXCEEDS_REMAINING",
          409,
          {
            leg: "vat",
            supplyType: balance.supply.supplyType,
            marginScheme: balance.margin !== null,
          },
          "Credit VAT exceeds the amount remaining for this tax treatment on the invoice."
        );
      }
      balances.set(key, balance);
    }
  }
  add(original, originalLines, 1);
  // The printed VAT caps a single taxable treatment. Mixed sales also need per-treatment caps.
  const mixedTaxableTreatments =
    [...balances.values()].filter(({ supply }) => supply.chargedVatRate > 0).length > 1;
  for (const { document, lines } of documents.values()) add(document, lines, -1);
  if (candidate) add(candidate.document, candidate.lines, -1, mixedTaxableTreatments);

  const vatFils = sumFils([
    toFils(original.vatAmount, { rounding: "halfUp" }),
    candidate ? toFils(candidate.document.vatAmount, { rounding: "halfUp" }) : 0,
    ...[...documents.values()].map(({ document }) =>
      toFils(document.vatAmount, { rounding: "halfUp" })
    ),
  ]);
  if (vatFils < 0) {
    throw new DomainError(
      "CREDIT_EXCEEDS_REMAINING",
      409,
      { leg: "vat" },
      "Credit VAT exceeds the remaining VAT on the invoice."
    );
  }
  for (const { supply, net, margin } of balances.values()) {
    // The gross proceeds less VAT comprise the taxable margin and the purchase cost.
    if (net < 0 || (margin !== null && (margin < 0 || margin > net))) {
      throw new DomainError(
        "CREDIT_EXCEEDS_REMAINING",
        409,
        { supplyType: supply.supplyType, marginScheme: margin !== null },
        "Credit exceeds the amount remaining for this tax treatment on the invoice."
      );
    }
  }
  return { balances: [...balances.values()], vatFils };
}

async function remainingCreditLines(tx: LedgerTx, original: Invoice, originalLines: InvoiceLine[]) {
  const { balances, vatFils } = await creditTaxBalances(tx, original, originalLines);
  const subtotalFils = sumFils(balances.map(({ net }) => net));
  const hasOrdinaryTreatment = balances.some(
    ({ supply, margin }) => supply.chargedVatRate > 0 && margin === null
  );
  const lines = balances
    // VAT 201 allocates the document's VAT to taxable lines, including a zero-net rounding credit.
    .filter(({ net, supply }) => net !== 0 || (vatFils > 0 && supply.chargedVatRate > 0))
    .map(({ supply, net, margin, vat }) => {
      const marginVat = hasOrdinaryTreatment ? Math.min(vatFils, Math.max(0, vat)) : vatFils;
      return {
        description: `Remaining balance of ${original.number}`,
        quantity: 1,
        netFils: net,
        unitPrice: Number(fromFils(net + (margin === null ? 0 : marginVat))),
        vatRate: supply.chargedVatRate,
        vatSupplyType: supply.supplyType,
        marginScheme: margin !== null,
        marginPurchaseCost: margin === null ? null : Number(fromFils(net - margin)),
      };
    });
  return { lines, subtotalFils, vatFils };
}

/**
 * T-236: a draft credit note copied the original's e-invoice transaction details when it was
 * created. If the user set them on the original afterwards, the note holds nothing (null), so at
 * issue it takes the original's current value. There is no override marker, so a note that
 * already holds a value is never overwritten (it is either the copy or a deliberate PUT). A
 * changed value drops the stored XML and its hash, as the PUT route does. Nothing already handed
 * to a provider is touched (canEditEInvoiceTransaction).
 */
async function refreshDraftNoteTransaction(tx: LedgerTx, original: Invoice, note: Invoice) {
  if (parseEInvoiceTransaction(note.einvoiceTransaction)) return;
  const current = parseEInvoiceTransaction(original.einvoiceTransaction);
  if (!current) return;
  const doc = await getEInvoiceDocument(note.companyId, note.id, tx);
  if (!canEditEInvoiceTransaction(note, doc)) return;
  await tx
    .update(invoices)
    .set({
      einvoiceTransaction: current,
      einvoiceXml: null,
      einvoiceHash: null,
      einvoiceStatus: "not_generated",
    })
    .where(and(eq(invoices.companyId, note.companyId), eq(invoices.id, note.id)));
  if (doc) {
    await upsertEInvoiceDocument(
      note.companyId,
      note.id,
      {
        xmlHash: null,
        validation: null,
        validatedAt: null,
        deliveryStatus: null,
        reportingStatus: null,
        reportBy: null,
      },
      tx
    );
  }
}

/**
 * A credit may not exceed what is left of the invoice in total, nor (by lines) what is left of
 * each tax treatment. Run when a draft is created, so a refused credit never takes a number, and
 * again when it is issued.
 */
async function assertCreditFits(
  tx: LedgerTx,
  original: Invoice,
  creditNote: Invoice,
  cnLines: InvoiceLine[],
  mode: "lines" | "remaining"
): Promise<{ cnTotalFils: number; remaining: number; creditedFils: number }> {
  const cnTotalFils = toFils(-creditNote.total, { rounding: "halfUp" });
  // Cap: never credit more than the invoice total in aggregate.
  const s = await invoiceSettlement(tx, original.id);
  const origTotal = toFils(original.total, { rounding: "halfUp" });
  const remaining = origTotal - s.creditedFils;
  if (remaining <= 0)
    throw new DomainError(
      "FULLY_CREDITED",
      409,
      undefined,
      "This invoice has already been fully credited."
    );
  if (cnTotalFils > remaining) {
    throw new DomainError(
      "CREDIT_EXCEEDS_REMAINING",
      409,
      { requested: fromFils(cnTotalFils), remaining: fromFils(remaining) },
      `Credit amount ${fromFils(cnTotalFils)} exceeds the remaining creditable balance ${fromFils(remaining)}.`
    );
  }
  if (mode === "lines") {
    const originalLines = await tx
      .select()
      .from(invoiceLines)
      .where(eq(invoiceLines.invoiceId, original.id));
    await creditTaxBalances(tx, original, originalLines, { document: creditNote, lines: cnLines });
  }
  return { cnTotalFils, remaining, creditedFils: s.creditedFils };
}

/** Issue a draft credit note: post its mirrored entry and move it to sent. */
async function issueCreditNoteLocked(
  tx: LedgerTx,
  original: Invoice,
  creditNote: Invoice,
  mode: "lines" | "remaining",
  userId: string
): Promise<CreditNoteResult> {
  const cnLines: InvoiceLine[] = await tx
    .select()
    .from(invoiceLines)
    .where(eq(invoiceLines.invoiceId, creditNote.id));
  const totals =
    mode === "remaining"
      ? ({
          lines: [],
          subtotalFils: toFils(-creditNote.subtotal, { rounding: "halfUp" }),
          vatFils: toFils(-creditNote.vatAmount, { rounding: "halfUp" }),
          totalFils: toFils(-creditNote.total, { rounding: "halfUp" }),
        } as unknown as SalesDocumentTotals)
      : totalsForStoredDocument(creditNote, cnLines);
  const { cnTotalFils, remaining, creditedFils } = await assertCreditFits(
    tx,
    original,
    creditNote,
    cnLines,
    mode
  );
  const effectiveMode = cnTotalFils === remaining ? "remaining" : mode;

  await refreshDraftNoteTransaction(tx, original, creditNote);

  const issued = await transitionRow<Invoice>(
    tx,
    invoices,
    creditNote.id,
    "draft",
    "sent",
    { issuedAt: new Date() },
    { machine: invoiceMachine }
  );
  if (!issued) throw new DomainError("CREDIT_NOTE_NOT_DRAFT", 409);

  // Products before the credit note's journal-number lock (see postRevenueInTx).
  const bundles =
    issued.restock !== false
      ? await lockSalesProductsHook(tx, original.companyId, cnLines)
      : undefined;
  const posted = await postCreditNoteInTx({
    tx,
    original,
    creditNote: issued,
    totals,
    lines: cnLines,
    mode: effectiveMode,
    creditDocFils: cnTotalFils,
    userId,
  });
  // C2 (RM3): a credit note on a disposal invoice adjusts the disposal result, not revenue.
  await inventoryHook("fixedAssets.onDisposalInvoiceCredited", tx, {
    companyId: original.companyId,
    originalInvoiceId: original.id,
    creditNoteId: issued.id,
    creditNoteNumber: issued.number,
    entryId: posted.entryId,
    date: dateOnly(issued.date),
    userId,
  });
  await inventoryHook("inventory.onCreditNoteIssued", tx, {
    original,
    creditNote: issued,
    lines: cnLines,
    userId,
    // S1: "return to stock?" — false writes the goods off (no stock in, COGS stays).
    restock: issued.restock !== false,
    bundles,
  });
  await refreshSettlementStatus(tx, original.id);
  return {
    creditNote: { ...issued, baseCurrencyAmount: posted.baseCurrencyAmount },
    journalEntryId: posted.entryId,
    customerCreditId: posted.customerCreditId,
    customerCreditFils: posted.customerCreditFils,
    capped: mode === "remaining" && creditedFils > 0,
  };
}

/** Issue a standalone draft credit note (POST /api/credit-notes/:id/issue). */
export async function issueDraftCreditNote(
  creditNoteId: string,
  companyId: string,
  userId: string
): Promise<CreditNoteResult> {
  const [cn] = await db.select().from(invoices).where(eq(invoices.id, creditNoteId));
  if (!cn || cn.companyId !== companyId || cn.invoiceType !== "credit_note") {
    throw new DomainError("CREDIT_NOTE_NOT_FOUND", 404);
  }
  if (!cn.originalInvoiceId) throw new DomainError("CREDIT_NOTE_HAS_NO_INVOICE", 422);
  return withDocumentLock(cn.originalInvoiceId, LOCK_NS.INVOICE_POSTING, async (tx) => {
    const original = await lockInvoice(tx, cn.originalInvoiceId!, companyId);
    assertCreditable(original);
    const [fresh] = await tx.select().from(invoices).where(eq(invoices.id, creditNoteId));
    if (fresh.status !== "draft") throw new DomainError("CREDIT_NOTE_NOT_DRAFT", 409);
    return issueCreditNoteLocked(tx, original, fresh, "lines", userId);
  });
}

/** Create a standalone DRAFT credit note (no journal until issued). */
export async function createDraftCreditNote(args: {
  invoiceId: string;
  companyId: string;
  lines?: CreditNoteLineInput[];
  date?: string;
  reason?: string;
  restock?: boolean;
  /** T-1099: repeat-save key. A repeat returns the credit note the key created (`replayed`). */
  keyScope?: RequestKeyScope | null;
}): Promise<Invoice & { replayed?: true }> {
  return withDocumentLock(args.invoiceId, LOCK_NS.INVOICE_POSTING, async (tx) => {
    // The document lock is a non-blocking try-lock, so taking the key's advisory lock (a blocking
    // wait) right after it cannot form a cycle; the key lock precedes every row lock.
    if (args.keyScope) {
      const hit = await claimRequestKey(tx, args.keyScope);
      if (hit) {
        const [existing] = await tx
          .select()
          .from(invoices)
          .where(
            and(
              eq(invoices.id, idOf(hit, "creditNoteId")),
              eq(invoices.companyId, args.companyId),
              eq(invoices.invoiceType, "credit_note")
            )
          );
        if (!existing || existing.status === "void") throw requestResultGone();
        return { ...existing, replayed: true as const };
      }
    }
    const original = await lockInvoice(tx, args.invoiceId, args.companyId);
    assertCreditable(original);
    const { creditNote, mode } = await insertCreditNoteDocument(tx, original, args);
    const cnLines: InvoiceLine[] = await tx
      .select()
      .from(invoiceLines)
      .where(eq(invoiceLines.invoiceId, creditNote.id));
    await assertCreditFits(tx, original, creditNote, cnLines, mode);
    if (args.keyScope) {
      await storeRequestKey(tx, args.keyScope, { creditNoteId: creditNote.id });
    }
    return creditNote;
  });
}

/**
 * Void an issued credit note: mirror-reverse its entry, close its unused
 * customer credit and restore the invoice's settlement status. Refused when
 * the credit it created has already been applied or refunded.
 */
export async function voidCreditNote(
  creditNoteId: string,
  companyId: string,
  userId: string,
  reason?: string
): Promise<Invoice> {
  const [cn] = await db.select().from(invoices).where(eq(invoices.id, creditNoteId));
  if (!cn || cn.companyId !== companyId || cn.invoiceType !== "credit_note") {
    throw new DomainError("CREDIT_NOTE_NOT_FOUND", 404);
  }
  const lockId = cn.originalInvoiceId ?? cn.id;
  return withDocumentLock(lockId, LOCK_NS.INVOICE_POSTING, async (tx) => {
    const fresh = await lockInvoice(tx, creditNoteId, companyId);
    if (fresh.status === "void") return fresh;
    await assertNoOutstandingEInvoiceHandoff(companyId, creditNoteId, tx);
    await assertNoDeliveredEInvoice(tx, companyId, "credit_note", creditNoteId);
    if (fresh.status === "draft") {
      const row = await transitionRow<Invoice>(
        tx,
        invoices,
        creditNoteId,
        "draft",
        "void",
        {},
        {
          machine: invoiceMachine,
        }
      );
      return row ?? fresh;
    }
    // Lock order matches applyCustomerCredit/refundCustomerCredit: original
    // invoice, then the credit rows, and only afterwards the journal advisory
    // lock (taken by reverseBySource). The credits are read after locking.
    if (cn.originalInvoiceId) await lockInvoice(tx, cn.originalInvoiceId, companyId);
    await tx.execute(
      sql`SELECT id FROM customer_credits
           WHERE company_id = ${companyId} AND source_type = 'credit_note'
             AND source_id = ${creditNoteId}
           ORDER BY id FOR UPDATE`
    );
    const credits = await tx
      .select()
      .from(customerCredits)
      .where(
        and(
          eq(customerCredits.companyId, companyId),
          eq(customerCredits.sourceType, "credit_note"),
          eq(customerCredits.sourceId, creditNoteId)
        )
      );
    for (const c of credits as CustomerCredit[]) {
      if (Number(c.remaining) !== Number(c.amount) && c.status !== "void") {
        throw new DomainError(
          "CUSTOMER_CREDIT_USED",
          409,
          { creditId: c.id },
          "The customer credit from this credit note has been applied or refunded. Reverse that first."
        );
      }
    }
    await inventoryHook("inventory.lockDocumentProducts", tx, {
      companyId,
      sourceType: "credit_note",
      sourceId: creditNoteId,
    });
    await reverseBySource(
      companyId,
      "invoice",
      creditNoteId,
      { void: true, reason: reason ?? "Credit note voided" },
      { actorId: userId, tx }
    );
    await inventoryHook("fixedAssets.onDisposalCreditVoided", tx, {
      companyId,
      originalInvoiceId: fresh.originalInvoiceId ?? null,
      creditNoteId,
      userId,
    });
    await inventoryHook("inventory.onCreditNoteVoided", tx, {
      companyId,
      creditNoteId,
      number: fresh.number,
      userId,
    });
    if (credits.length) {
      await tx
        .update(customerCredits)
        .set({ status: "void", remaining: 0, updatedAt: new Date() })
        .where(
          inArray(
            customerCredits.id,
            credits.map((c: CustomerCredit) => c.id)
          )
        );
    }
    const row = await transitionRow<Invoice>(
      tx,
      invoices,
      creditNoteId,
      fresh.status,
      "void",
      {},
      {
        machine: invoiceMachine,
      }
    );
    if (!row) throw new DomainError("CREDIT_NOTE_STATE_CHANGED", 409);
    if (cn.originalInvoiceId) await refreshSettlementStatus(tx, cn.originalInvoiceId);
    return row;
  });
}

// ─── Debit notes ────────────────────────────────────────────────────────────

/** Allocate a document number for a sales document type inside `tx`. */
export function allocateSalesNumber(
  tx: LedgerTx,
  companyId: string,
  docType: InvoiceDocType,
  date: Date
): Promise<string> {
  return allocateInvoiceNumber(companyId, docType, date, tx);
}

/** Used by tests/diagnostics: the journal lines of an entry. */
export async function entryLines(entryId: string) {
  return db.select().from(journalLines).where(eq(journalLines.entryId, entryId));
}

// ─── Customer defaults (R03-10, R03-25) ─────────────────────────────────────

export interface CustomerHeaderInput {
  contactId?: string | null;
  customerName?: string | null;
  customerTrn?: string | null;
  customerAddress?: string | null;
  paymentTerms?: string | null;
  placeOfSupplyEmirate?: string | null;
  dueDate?: string | null;
  date: string;
}

export interface CustomerHeader {
  contactId: string | null;
  customerName: string;
  customerTrn: string | null;
  customerAddress: string | null;
  paymentTerms: string | null;
  placeOfSupplyEmirate: string | null;
  dueDate: string | null;
}

/**
 * Fill the customer header from the linked contact (TRN, address, payment
 * terms, emirate) and the company (place-of-supply fallback); compute the due
 * date from the payment terms when none is given. Explicit values win.
 */
export async function resolveCustomerHeader(
  companyId: string,
  input: CustomerHeaderInput,
  helpers: {
    dueDateFromTerms: (d: string, t: string | null | undefined) => string | null;
    termsFromDays: (n: number | null | undefined) => string | null;
  },
  tx: LedgerTx = db
): Promise<CustomerHeader> {
  let contact: typeof customerContacts.$inferSelect | undefined;
  if (input.contactId) {
    [contact] = await tx
      .select()
      .from(customerContacts)
      .where(
        and(eq(customerContacts.id, input.contactId), eq(customerContacts.companyId, companyId))
      );
    if (!contact) throw new DomainError("CONTACT_NOT_FOUND", 404, { contactId: input.contactId });
  }
  const customerName = (input.customerName || contact?.name || "").trim();
  if (!customerName) {
    throw new DomainError(
      "CUSTOMER_REQUIRED",
      400,
      { fields: { customerName: ["Customer name or contactId is required"] } },
      "Customer name or contactId is required"
    );
  }
  const address =
    input.customerAddress ??
    (contact
      ? [contact.address, contact.city, contact.country]
          .filter((x) => x && String(x).trim())
          .join(", ") || null
      : null);
  const paymentTerms =
    input.paymentTerms ?? (contact ? helpers.termsFromDays(contact.paymentTerms) : null) ?? "net30";
  let emirate = input.placeOfSupplyEmirate ?? contact?.emirate ?? null;
  if (!emirate) {
    const [co] = await tx
      .select({ emirate: companies.emirate })
      .from(companies)
      .where(eq(companies.id, companyId));
    emirate = co?.emirate ?? null;
  }
  return {
    contactId: contact?.id ?? input.contactId ?? null,
    customerName,
    customerTrn: input.customerTrn ?? contact?.trnNumber ?? null,
    customerAddress: address,
    paymentTerms,
    placeOfSupplyEmirate: emirate,
    dueDate: input.dueDate ?? helpers.dueDateFromTerms(input.date, paymentTerms),
  };
}

/** Standard-rated supplies of a VAT-registered company need a place of supply (VAT 201 Box 1). */
export async function assertPlaceOfSupply(
  companyId: string,
  emirate: string | null,
  supplyTypes: string[],
  tx: LedgerTx = db
): Promise<void> {
  if (emirate || !supplyTypes.includes("standard_rated")) return;
  const [co] = await tx
    .select({ trn: companies.trnVatNumber })
    .from(companies)
    .where(eq(companies.id, companyId));
  if (co?.trn) {
    throw new DomainError(
      "PLACE_OF_SUPPLY_REQUIRED",
      422,
      { fields: { placeOfSupplyEmirate: ["Choose the emirate of supply"] } },
      "Standard-rated supplies need a place of supply (emirate). Set it on the invoice, the contact or the company."
    );
  }
}
