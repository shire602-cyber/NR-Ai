/**
 * The VAT engine (W4-E, R07-03). The ONE implementation of the UAE VAT 201 return: vat.routes
 * generate, VAT autopilot, the reports vat-summary / vat-return handlers and the firm VAT
 * workspace all call `computeVat201` and nothing else.
 *
 * Sources (all converted to AED at the document's own rate, integer fils, one rounding per
 * document and bucket):
 *   - issued invoices, debit notes and credit notes (invoice_lines.net_amount + vat_supply_type
 *     via classifySupply; Box 1 by the invoice's place-of-supply emirate — never a default)
 *   - approved vendor bills (lines' supply type; reverse charge; imports from customs VAT;
 *     designated zone; partial recovery %) and vendor debit notes
 *   - posted receipts (recoverable / blocked split recorded at posting, receipt_vat_treatments)
 *   - bad-debt relief claims and their reversals
 *   - return adjustments (tourist refunds, import adjustments, corrections / voluntary disclosure)
 *   - manual VAT journal lines: lines on VAT control accounts whose entry did not come from one
 *     of the documents above, included as adjustments with their source.
 * Partial-exemption apportionment (company.exempt_supply_ratio, Art. 55) reduces recoverable
 * input VAT. VAT groups aggregate members and eliminate intra-group supplies (TRN match).
 */
import { depositApplicationTaxDateSql, salesTaxPointSql } from "./sales-tax-point";
import { and, eq, gte, inArray, lte, sql } from "drizzle-orm";
import { db } from "../db";
import { DomainError } from "../errors";
import { invoiceLines, invoices, type InvoiceLine } from "../../shared/schema";
import { toFils } from "../../shared/money";
import { isFifteenDigitTrn } from "../../shared/uae-trn";
import {
  hasHeaderOnlyBillVat,
  isBillWideReverseCharge,
  isLegacyBill,
} from "../../shared/bill-line-edit";
import {
  classifySupply,
  type RevenueAccountRole,
  type Vat201Family,
} from "../../shared/vat-classification";
import {
  revenueRoleForCode,
  SALES_CODES,
  totalsForStoredDocument,
} from "../services/invoice-posting.service";
import { ledgerLines } from "../reporting";
import { localDateSql } from "../reporting/settlement";
import { isForeignCurrency, loadBaseCurrency, type LedgerTx } from "../ledger";
import { ledgerQueryable } from "../ledger/tx";
import { loadVatGroupForRepresentative, type VatGroupInfo } from "../ledger/vat-group-scope";
import { has, resolve } from "../platform/service-registry";
import type { FxCreateVatFilingConverter } from "../services/fx";
import {
  addDelta,
  boxesToAed,
  deriveTotals,
  emptyBoxes,
  familyNeedsEmirate,
  inputEffect,
  normaliseEmirate,
  outputEffect,
  purchaseDelta,
  purchaseKindFor,
  recoverableShare,
  salesDelta,
  toBaseFils,
  EMIRATE_BOX_PREFIX,
  type BoxDelta,
  type Emirate,
  type Vat201Aed,
  type Vat201Fils,
  type Vat201Key,
} from "./vat-boxes";
import { BAD_DEBT_RECOVERY_IN_LEDGER_SQL } from "./bad-debt-recovery-sql";
import { frequencyOf, vatDueDate, type VatFrequency } from "./vat-periods";
import { computePartialExemption, type PartialExemptionResult } from "./partial-exemption";
import {
  buildReconciliation,
  categoryForSource,
  VAT_SETTLEMENT_SOURCE,
  type ReconCategory,
  type VatReconciliation,
} from "./vat-reconciliation";
import { nrTableEligibleSqlText } from "../services/firm/nr-table-eligibility";

const POSTED_ROLE_FAMILY: Record<RevenueAccountRole, Vat201Family> = {
  standard_sales: "standard",
  zero_rated_sales: "zero_rated",
  exempt_sales: "exempt",
  out_of_scope_revenue: "out_of_scope",
};

export const VAT_ENGINE_VERSION = "w4e-1";

export type VatSourceType =
  | "invoice"
  | "credit_note"
  | "debit_note"
  | "bill"
  | "vendor_debit_note"
  | "receipt"
  | "expense_claim"
  | "fixed_asset_disposal"
  | "fixed_asset_acquisition"
  | "bad_debt_relief"
  | "bad_debt_relief_reversal"
  | "customer_deposit"
  | "customer_deposit_applied"
  | "return_adjustment"
  | "partial_exemption"
  | "bank_line_entry"
  | "journal";

export interface VatContribution {
  sourceType: VatSourceType;
  sourceId: string;
  reference: string | null;
  date: string;
  counterparty: string | null;
  counterpartyTrn: string | null;
  emirate: Emirate | null;
  family: Vat201Family | "purchase" | "adjustment";
  /** Box deltas in fils. */
  boxes: BoxDelta;
  /** Reconciliation bucket. */
  category: ReconCategory;
  /** Whether this contribution is expected in the GL (false: return-only adjustment). */
  inLedger: boolean;
  /** Journal entry source when the contribution comes from the GL. */
  ledgerSource?: string;
  memo?: string | null;
  /** Box deltas in the functional currency when the return was converted into AED. */
  baseBoxes?: BoxDelta;
  /**
   * T-634: the document's own AED figures when it was issued in AED by a company whose books are
   * in another currency. They are filed as they are: converting the booked functional-currency
   * amount back at the official rate would not reproduce what the invoice shows.
   */
  aedBoxes?: BoxDelta;
  /**
   * With aedBoxes: the functional-currency boxes converted at the official rate. Only the VAT
   * group reconciliation uses it, so a member's AED ledger (converted the same way) is compared
   * like with like and shows no false variance from the document-vs-official rate difference.
   */
  reconBoxes?: BoxDelta;
  /** A1 (C6): direct attribution of the input VAT (default residual). */
  attribution?: InputVatAttribution;
}

/** Exec. Reg. Art. 55: input VAT wholly for taxable / wholly for exempt supplies, or residual. */
export type InputVatAttribution = "taxable" | "exempt" | "residual";

export interface VatIssue {
  code:
    | "EMIRATE_MISSING"
    | "NO_EXCHANGE_RATE"
    | "COMPANY_EMIRATE_MISSING"
    | "INVALID_TRN"
    | "NO_TRN"
    | "INPUT_VAT_NO_SUPPLIER_TRN"
    | "VAT_PRE_REGISTRATION_EXCLUDED"
    | "VAT_GROUP_PARTIAL_EXEMPTION_UNSUPPORTED"
    | "EXPENSE_CLAIM_VAT_UNRECONCILED"
    | "VAT_FX_RATE_STALE"
    | "VAT_FX_RATE_UNOFFICIAL";
  message: string;
  /**
   * X6a: "warning" issues are listed with the return but do not make it incomplete or block
   * generation; every other issue is blocking ("error", the default when absent).
   */
  severity?: "error" | "warning";
  documentType?: string;
  documentId?: string;
  reference?: string | null;
  /** T-634 FX warnings: supply date, date and source of the rate used, and the rate (AED per unit). */
  supplyDate?: string;
  rateDate?: string;
  rateSource?: string;
  rateAgeDays?: number;
  rate?: string;
  baseCurrency?: string;
}

export interface VatCompanyConfig {
  id: string;
  name: string;
  trn: string | null;
  emirate: Emirate | null;
  frequency: VatFrequency;
  startMonth: number;
  exemptSupplyRatio: number;
  /** A1 (C6): partial exemption switched on for the company. */
  partialExemptionEnabled: boolean;
  /** Functional currency; the return is always filed in AED (fx.toVatFilingCurrency). */
  baseCurrency: string;
  /** VAT registration effective Dubai day (YYYY-MM-DD), when recorded. T-555. */
  registrationDate: string | null;
}

export interface VatFilingCurrency {
  baseCurrency: string;
  filingCurrency: "AED";
  /** True when the boxes were converted from the functional currency into AED. */
  converted: boolean;
  /** Rates used, by document date (AED per base unit). */
  rates: Array<{
    date: string;
    rate: string;
    /** T-634: date and kind of the rate row used (official, or the company's own). */
    rateDate?: string;
    basis?: "official" | "company";
  }>;
}

export interface VatComputation {
  engineVersion: string;
  companyId: string;
  company: VatCompanyConfig;
  period: { from: string; to: string; dueDate: string };
  boxesFils: Vat201Fils;
  boxes: Vat201Aed;
  contributions: VatContribution[];
  excluded: {
    outOfScopeFils: number;
    outOfScope: Array<{
      sourceType: string;
      sourceId: string;
      reference: string | null;
      netFils: number;
    }>;
    intraGroup: Array<{ sourceType: string; sourceId: string; reference: string | null }>;
  };
  issues: VatIssue[];
  complete: boolean;
  partialExemption: Partial<PartialExemptionResult> & {
    exemptSupplyRatio: number;
    recoverableRatio: number;
    grossInputVatFils: number;
    apportionedFils: number;
    /** Irrecoverable input VAT already posted to the GL (Dr 5160 / Cr 1050) for the period. */
    postedFils?: number;
    unpostedFils?: number;
  };
  counts: Record<string, number>;
  reconciliation: VatReconciliation;
  group: VatGroupInfo | null;
  /** S1 (W5-C, R14-19): currency of the boxes; reconciliation stays in the functional currency. */
  currency: VatFilingCurrency;
}

export interface ComputeVatInput {
  companyId: string;
  from: string;
  to: string;
  /** Reports: collect blocking issues instead of throwing 422. */
  allowIncomplete?: boolean;
  /** Representative member: aggregate the VAT group's members. Default true when grouped. */
  includeGroup?: boolean;
}

const VAT_PERIOD_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * T-789: `from`/`to` are calendar dates (YYYY-MM-DD). The type says so, but tests are excluded
 * from tsc, so a Date or ISO timestamp could reach the SQL date comparisons and shift the period.
 */
export function assertVatPeriodDates(input: { from: unknown; to: unknown }): void {
  for (const value of [input.from, input.to]) {
    if (typeof value !== "string" || !VAT_PERIOD_DATE_RE.test(value)) {
      throw new DomainError("VAT_PERIOD_DATE_INVALID", 400);
    }
    // Real calendar date: 2026-02-30 and 2026-13-01 round-trip to a different day (or NaN).
    const d = new Date(`${value}T00:00:00.000Z`);
    if (Number.isNaN(d.getTime()) || d.toISOString().slice(0, 10) !== value) {
      throw new DomainError("VAT_PERIOD_DATE_INVALID", 400);
    }
  }
}

// ─── Company config ──────────────────────────────────────────────────────

export async function loadVatCompany(companyId: string, tx?: LedgerTx): Promise<VatCompanyConfig> {
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT id, name, emirate, trn_vat_number, vat_filing_frequency,
            COALESCE(vat_period_start_month, 1) AS start_month,
            COALESCE(exempt_supply_ratio, 0) AS exempt_ratio, company_type,
            COALESCE(partial_exemption_enabled, false) AS partial_exemption_enabled,
            COALESCE(NULLIF(base_currency, ''), 'AED') AS base_currency,
            ${nrTableEligibleSqlText("companies.id")} AS nr_table_eligible,
            ((tax_registration_date + interval '4 hours')::date)::text AS registration_date
       FROM companies WHERE id = $1`,
    [companyId]
  );
  const r = rows[0];
  if (!r) throw new DomainError("COMPANY_NOT_FOUND", 404);
  let startMonth = Number(r.start_month) || 1;
  try {
    const { resolveNrClientVatPeriodStartMonth } = await import("../services/firm-clients.service");
    startMonth = resolveNrClientVatPeriodStartMonth(
      String(r.name),
      startMonth,
      (r.company_type as string | null) ?? null,
      r.nr_table_eligible === true
    );
  } catch {
    // firm module unavailable: keep the stored month
  }
  return {
    id: r.id,
    name: r.name,
    trn: r.trn_vat_number ?? null,
    emirate: normaliseEmirate(r.emirate),
    frequency: frequencyOf(r.vat_filing_frequency),
    startMonth,
    // A1: the column is selected as exempt_ratio (reading exempt_supply_ratio was always 0).
    exemptSupplyRatio: Math.min(1, Math.max(0, Number(r.exempt_ratio) || 0)),
    partialExemptionEnabled: r.partial_exemption_enabled === true,
    baseCurrency: String(r.base_currency || VAT_FILING_CURRENCY).toUpperCase(),
    registrationDate: (r.registration_date as string | null) ?? null,
  };
}

// ─── helpers ─────────────────────────────────────────────────────────────

/** ISO day plus n days (UTC arithmetic on a plain date). */
function addDays(iso: string, n: number): string {
  const d = new Date(`${iso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}

export const fils = (v: unknown): number =>
  v === null || v === undefined || v === "" ? 0 : toFils(String(v), { rounding: "halfUp" });

const isoOf = (v: unknown): string =>
  v instanceof Date ? v.toISOString().slice(0, 10) : String(v ?? "").slice(0, 10);

/**
 * The document's rate into the company's functional (base) currency: "1" for a document in the
 * base currency (S1: not hard-coded AED, so a USD company's AED invoice uses its stored rate).
 */
export function rateText(currency: unknown, rate: unknown, base = "AED"): string | null {
  const cur = String(currency || base).toUpperCase();
  if (cur === base) return "1";
  const n = Number(rate);
  if (!Number.isFinite(n) || n <= 0) return null;
  return String(rate);
}

const DOC_SOURCES = new Set([
  "invoice",
  "bill",
  "bill_reversal",
  "receipt",
  "expense_claim",
  "vendor_debit_note",
  "vat_bad_debt_relief",
  "fixed_asset",
  "vat_partial_exemption",
  "customer_deposit",
]);

// ─── main ────────────────────────────────────────────────────────────────

export async function computeVat201(
  input: ComputeVatInput,
  tx?: LedgerTx,
  filingVatGroup?: VatGroupInfo | null
): Promise<VatComputation> {
  assertVatPeriodDates(input);
  const company = await loadVatCompany(input.companyId, tx);
  if (input.includeGroup !== false) {
    const configured =
      filingVatGroup === undefined
        ? await loadVatGroupForRepresentative(input.companyId, tx)
        : null;
    const group = filingVatGroup ?? (configured?.memberAuthority ? configured : null);
    if (group) return computeGroup(input, company, group, tx);
  }
  // T-555: documents dated before the VAT registration date are not reported. The filing
  // period (and return adjustments, matched on it) is unchanged; only the document range moves.
  const reg = company.registrationDate;
  const documentsFrom =
    reg && reg > input.from ? (reg <= input.to ? reg : addDays(input.to, 1)) : null;
  const single = await computeSingle(input, company, new Set(), tx, documentsFrom ?? undefined);
  if (documentsFrom && reg) {
    const pre = await computeSingle(
      { ...input, to: addDays(documentsFrom, -1) },
      company,
      new Set(),
      tx,
      undefined,
      true
    );
    const outputFils = Math.round(pre.boxesFils.box12TotalDueTax ?? 0);
    const inputFils = Math.round(pre.boxesFils.box13RecoverableTax ?? 0);
    const docs = Object.entries(pre.counts)
      .filter(([k]) => k !== "returnAdjustments")
      .reduce((n, [, v]) => n + v, 0);
    if (outputFils !== 0 || inputFils !== 0) {
      const aed = (f: number) => (f / 100).toFixed(2);
      single.issues.push({
        code: "VAT_PRE_REGISTRATION_EXCLUDED",
        severity: "warning",
        message: `${docs} document(s) dated before the VAT registration date ${reg} are not on this return (output VAT ${aed(outputFils)}, input VAT up to ${aed(inputFils)}). Eligible pre-registration input tax can be claimed with an input_correction return adjustment (Box 9 adjustment).`,
      });
    }
  }
  if (!input.allowIncomplete && blockingIssues(single.issues).length > 0)
    throwBlocking(blockingIssues(single.issues));
  return single;
}

/**
 * T-728: scale a functional-currency treatment amount (fils) to the AED document by
 * value * cur / book. The multiply comes first so there is a single rounding, which is exact
 * while value * cur stays below 2^53, as in the bill path. A zero booked amount scales to 0
 * (the caller falls back to the document figure where it needs one).
 */
export function scaleTreatmentFils(value: number, cur: number, book: number): number {
  return book === 0 ? 0 : Math.round((value * cur) / book);
}

/** Issues that make a return incomplete (warnings are listed but never block). */
export function blockingIssues(issues: VatIssue[]): VatIssue[] {
  return issues.filter((i) => i.severity !== "warning");
}

/**
 * X6a (beat item 6): input VAT recovered on a purchase whose supplier has no valid TRN. Art. 55
 * of the VAT Law only allows recovery against a tax invoice, which carries the supplier's TRN, so
 * the return lists these for review (a warning: the user may hold a valid tax invoice and only
 * the TRN field is missing in Ticked).
 */
export function inputVatWithoutSupplierTrn(contributions: VatContribution[]): VatIssue[] {
  const seen = new Set<string>();
  const out: VatIssue[] = [];
  for (const c of contributions) {
    if (c.sourceType !== "bill" && c.sourceType !== "receipt") continue;
    if (!((c.boxes.box9ExpensesVat ?? 0) > 0)) continue;
    if (isFifteenDigitTrn(c.counterpartyTrn)) continue;
    const key = `${c.sourceType}:${c.sourceId}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      code: "INPUT_VAT_NO_SUPPLIER_TRN",
      severity: "warning",
      message: `Input VAT is claimed on ${c.sourceType === "bill" ? "bill" : "receipt"} ${c.reference ?? c.sourceId}${c.counterparty ? ` from ${c.counterparty}` : ""}, but the supplier has no valid TRN. Input VAT is only recoverable against a tax invoice that shows the supplier's TRN: add the TRN, or stop claiming the VAT.`,
      documentType: c.sourceType,
      documentId: c.sourceId,
      reference: c.reference,
    });
  }
  return out;
}

function throwBlocking(issues: VatIssue[]): never {
  const first = issues[0];
  const emirate = issues.filter((i) => i.code === "EMIRATE_MISSING");
  if (emirate.length > 0) {
    throw new DomainError(
      "EMIRATE_MISSING",
      422,
      {
        documents: emirate.map((i) => ({
          documentType: i.documentType,
          documentId: i.documentId,
          reference: i.reference,
        })),
      },
      `Box 1 needs the emirate of supply for every standard-rated supply. Set it on: ${emirate
        .map((i) => i.reference || i.documentId)
        .join(", ")}`
    );
  }
  throw new DomainError(first.code, 422, { issues }, first.message);
}

async function computeSingle(
  input: ComputeVatInput,
  company: VatCompanyConfig,
  eliminateTrns: Set<string>,
  tx?: LedgerTx,
  /** T-555: lower bound for dated documents; `from` stays the filing period (return adjustments). */
  documentsFrom?: string,
  /** T-555: the pre-registration pass counts documents only, never saved return adjustments. */
  skipReturnAdjustments = false
): Promise<VatComputation> {
  const { companyId, from: filingFrom, to } = input;
  const from = documentsFrom ?? filingFrom;
  const boxes = emptyBoxes();
  const contributions: VatContribution[] = [];
  const issues: VatIssue[] = [];
  const excluded: VatComputation["excluded"] = {
    outOfScopeFils: 0,
    outOfScope: [],
    intraGroup: [],
  };
  const counts: Record<string, number> = {
    invoices: 0,
    creditNotes: 0,
    debitNotes: 0,
    bills: 0,
    vendorDebitNotes: 0,
    receipts: 0,
    expenseClaims: 0,
    fixedAssetDisposals: 0,
    badDebtRelief: 0,
    returnAdjustments: 0,
    journalAdjustments: 0,
  };
  const push = (c: VatContribution) => {
    contributions.push(c);
    addDelta(boxes, c.boxes);
  };

  await collectInvoices(companyId, from, to, eliminateTrns, push, issues, excluded, counts, tx);
  await collectBills(
    companyId,
    from,
    to,
    eliminateTrns,
    push,
    excluded,
    counts,
    tx,
    skipReturnAdjustments
  );
  await collectVendorDebitNotes(companyId, from, to, eliminateTrns, push, excluded, counts, tx);
  await collectReceipts(companyId, from, to, eliminateTrns, push, counts, tx);
  await collectExpenseClaims(companyId, from, to, push, issues, counts, tx);
  await collectFixedAssetDisposals(companyId, from, to, company, push, issues, counts, tx);
  await collectFixedAssetAcquisitions(companyId, from, to, push, counts, tx);
  await collectBadDebtRelief(companyId, from, to, push, counts, tx);
  await collectCustomerDeposits(companyId, from, to, push, counts, tx);
  if (!skipReturnAdjustments)
    await collectReturnAdjustments(companyId, filingFrom, to, company, push, issues, counts, tx);
  const bankEntries = await collectBankLineEntries(
    companyId,
    from,
    to,
    company,
    push,
    issues,
    counts,
    tx
  );
  const vatAccounts = await loadVatAccounts(companyId, tx);
  // WQ3 (9.4): manual journal lines with a VAT treatment are ordinary supplies / purchases.
  const journalVatEntries = await collectJournalLineVat(
    companyId,
    from,
    to,
    company,
    vatAccounts,
    push,
    issues,
    counts,
    tx
  );
  const gl = await collectLedger(
    companyId,
    from,
    to,
    vatAccounts,
    new Set([...bankEntries, ...journalVatEntries]),
    tx
  );
  for (const j of gl.manual) {
    const delta: BoxDelta = {};
    if (j.outputFils !== 0) {
      if (!company.emirate) {
        issues.push({
          code: "COMPANY_EMIRATE_MISSING",
          message:
            "Set the company's emirate: manual output-VAT journal adjustments are reported in its Box 1 adjustment column.",
          documentType: "journal",
          documentId: j.entryId,
          reference: j.entryNumber,
        });
      } else {
        delta[`${EMIRATE_BOX_PREFIX[company.emirate]}Adj` as Vat201Key] = j.outputFils;
      }
    }
    if (j.inputFils !== 0) delta.box9ExpensesAdj = j.inputFils;
    counts.journalAdjustments += 1;
    push({
      sourceType: "journal",
      sourceId: j.entryId,
      reference: j.entryNumber,
      date: j.date,
      counterparty: null,
      counterpartyTrn: null,
      emirate: company.emirate,
      family: "adjustment",
      boxes: delta,
      category: categoryForSource(j.source),
      inLedger: true,
      ledgerSource: j.source,
      memo: j.memo,
    });
  }

  // A1 (C6, Exec. Reg. Art. 55): direct attribution first, then the residual input VAT is
  // apportioned by the period's standard-method ratio. The irrecoverable part is a GL cost
  // (posted when the return is made ready / submitted), so the contribution is in the ledger.
  const pe = computePartialExemption(boxes, contributions, {
    enabled: company.partialExemptionEnabled || company.exemptSupplyRatio > 0,
    fallbackExemptRatio: company.exemptSupplyRatio,
  });
  const grossInputVatFils = pe.grossInputVatFils;
  const apportionedFils = pe.apportionedFils;
  const postedPartialExemptionFils = -(gl.byCategory.get("partial_exemption")?.input ?? 0);
  if (apportionedFils !== 0) {
    push({
      sourceType: "partial_exemption",
      sourceId: companyId,
      reference: `Art. 55 ${pe.method} method: ${(pe.recoverableRatio * 100).toFixed(2)}% of residual input VAT recoverable`,
      date: to,
      counterparty: null,
      counterpartyTrn: null,
      emirate: null,
      family: "adjustment",
      boxes: pe.delta,
      category: "partial_exemption",
      inLedger: true,
      ledgerSource: "vat_partial_exemption",
    });
  }

  issues.push(...inputVatWithoutSupplierTrn(contributions));

  // The VAT-to-GL reconciliation compares like with like: functional currency.
  const reconciliation = buildReconciliation({
    boxes: deriveTotals(boxes),
    contributions,
    ledgerByCategory: gl.byCategory,
    hasVatAccounts: vatAccounts.length > 0,
  });
  // S1 (W5-C, R14-19): the return is filed in AED whatever the functional currency.
  const currency = await convertToFilingCurrency(companyId, company, contributions, issues, tx);
  const filed = emptyBoxes();
  for (const c of contributions) addDelta(filed, c.boxes);
  const boxesFils = deriveTotals(currency.converted ? filed : boxes);

  const result: VatComputation = {
    engineVersion: VAT_ENGINE_VERSION,
    companyId,
    company,
    period: { from: filingFrom, to, dueDate: vatDueDate(to) },
    currency,
    boxesFils,
    boxes: boxesToAed(boxesFils),
    contributions,
    excluded,
    issues,
    complete: blockingIssues(issues).length === 0,
    partialExemption: {
      ...pe,
      exemptSupplyRatio: pe.exemptSupplyRatio,
      recoverableRatio: pe.recoverableRatio,
      grossInputVatFils,
      apportionedFils,
      postedFils: postedPartialExemptionFils,
      unpostedFils: apportionedFils - postedPartialExemptionFils,
    },
    counts,
    reconciliation,
    group: null,
  };
  ledgerByDate.set(result, gl.byCategoryDate);
  return result;
}

/** Internal: each single computation's VAT GL balances by (category, date), for group FX (S8). */
const ledgerByDate = new WeakMap<VatComputation, LedgerVat["byCategoryDate"]>();

/** Filing uses each member's functional-currency evidence without exposing it in preview JSON. */
const memberComputations = new WeakMap<VatComputation, VatComputation[]>();

export function vatMemberComputations(computation: VatComputation): VatComputation[] {
  return memberComputations.get(computation) ?? [computation];
}

// ─── Filing currency (S1, W5-C follow-up) ────────────────────────────────

const VAT_FILING_CURRENCY = "AED";

/**
 * T-1045: one AED converter per computation (and company). It resolves the rate once per distinct
 * date, so a return with thousands of documents asks the database a handful of times; every amount
 * is still converted on its own with the FX service's rounding. Never share it across calls.
 */
async function resolveToAed(
  companyId: string,
  tx?: LedgerTx
): Promise<ReturnType<FxCreateVatFilingConverter>> {
  if (!has("fx.createVatFilingConverter")) {
    const fx = await import("../services/fx");
    fx.registerFxServices();
  }
  return resolve<FxCreateVatFilingConverter>("fx.createVatFilingConverter")(companyId, tx);
}

/**
 * Convert every contribution's box deltas from the functional currency into AED at the document
 * date through `fx.toVatFilingCurrency` (identity for an AED company). Each delta is converted on
 * its own (integer fils, the FX service's rounding). A date without a rate is a blocking
 * NO_EXCHANGE_RATE issue; the contribution keeps its functional-currency figures.
 */
async function convertToFilingCurrency(
  companyId: string,
  company: VatCompanyConfig,
  contributions: VatContribution[],
  issues: VatIssue[],
  tx?: LedgerTx
): Promise<VatFilingCurrency> {
  const out: VatFilingCurrency = {
    baseCurrency: company.baseCurrency,
    filingCurrency: VAT_FILING_CURRENCY,
    converted: false,
    rates: [],
  };
  if (company.baseCurrency === VAT_FILING_CURRENCY || contributions.length === 0) return out;
  const toAed = await resolveToAed(companyId, tx);
  const rates = new Map<
    string,
    { rate: string; rateDate: string; basis: "official" | "company" }
  >();
  const warned = new Set<string>();
  const missing = new Set<string>();
  for (const c of contributions) {
    if (c.aedBoxes) {
      const reconBoxes: BoxDelta = {};
      try {
        for (const [key, value] of Object.entries(c.boxes) as Array<[Vat201Key, number]>) {
          if (value) reconBoxes[key] = (await toAed(value, c.date)).fils;
        }
        c.reconBoxes = reconBoxes;
      } catch (err) {
        if (!(err instanceof DomainError && err.code === "NO_EXCHANGE_RATE")) throw err;
      }
      c.baseBoxes = c.boxes;
      c.boxes = c.aedBoxes;
      continue;
    }
    if (missing.has(c.date)) continue;
    const converted: BoxDelta = {};
    try {
      for (const [key, value] of Object.entries(c.boxes) as Array<[Vat201Key, number]>) {
        if (!value) continue;
        const r = await toAed(value, c.date);
        converted[key] = r.fils;
        rates.set(c.date, {
          rate: r.rate,
          rateDate: r.rateDate,
          basis: r.basis === "company" ? "company" : "official",
        });
        if (r.warningCode && !warned.has(`${r.warningCode}:${c.date}`)) {
          warned.add(`${r.warningCode}:${c.date}`);
          issues.push({
            code: r.warningCode,
            severity: "warning",
            message:
              r.warningCode === "VAT_FX_RATE_STALE"
                ? `Supplies dated ${c.date} were converted from ${company.baseCurrency} to AED at the official ${r.rateSource.toUpperCase()} rate of ${r.rateDate} (${r.rate}), ${r.rateAgeDays} day(s) before the supply date: no more recent official rate is available.`
                : r.rateScope === "company"
                  ? `Supplies dated ${c.date} were converted from ${company.baseCurrency} to AED at the company's own rate (${r.rate}, dated ${r.rateDate}): no official CBUAE rate is available within 7 days.`
                  : `Supplies dated ${c.date} were converted from ${company.baseCurrency} to AED at a non-official stored rate (${r.rate}, source ${r.rateSource}, dated ${r.rateDate}): no official CBUAE rate is available within 7 days.`,
            supplyDate: c.date,
            rateDate: r.rateDate,
            rateSource: r.rateSource,
            rateAgeDays: r.rateAgeDays,
            rate: r.rate,
            baseCurrency: company.baseCurrency,
          });
        }
      }
    } catch (err) {
      if (err instanceof DomainError && err.code === "NO_EXCHANGE_RATE") {
        missing.add(c.date);
        issues.push({
          code: "NO_EXCHANGE_RATE",
          message: `No ${company.baseCurrency}→AED rate on or before ${c.date}: the VAT return is filed in AED`,
          documentType: c.sourceType,
          documentId: c.sourceId,
          reference: c.reference,
        });
        continue;
      }
      throw err;
    }
    c.baseBoxes = c.boxes;
    c.boxes = converted;
  }
  out.converted = true;
  out.rates = [...rates.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([date, r]) => ({ date, ...r }));
  return out;
}

// ─── Sales: invoices, debit notes, credit notes ──────────────────────────

async function collectInvoices(
  companyId: string,
  from: string,
  to: string,
  eliminateTrns: Set<string>,
  push: (c: VatContribution) => void,
  issues: VatIssue[],
  excluded: VatComputation["excluded"],
  counts: Record<string, number>,
  tx?: LedgerTx
) {
  const baseCurrency = await loadBaseCurrency(companyId, tx);
  const taxPoint = sql.raw(salesTaxPointSql("invoices"));
  const docs = await (tx ?? db)
    .select({ invoice: invoices, taxPoint: sql<string>`(${taxPoint})::text` })
    .from(invoices)
    .where(
      and(
        eq(invoices.companyId, companyId),
        gte(invoices.date, sql`${from}::date`),
        gte(taxPoint, sql`${from}::date`),
        lte(taxPoint, sql`${to}::date`),
        sql`${invoices.status} NOT IN ('draft','void','cancelled')`
      )
    );
  if (docs.length === 0) return;
  const lines: InvoiceLine[] = await (tx ?? db)
    .select()
    .from(invoiceLines)
    .where(
      inArray(
        invoiceLines.invoiceId,
        docs.map(({ invoice }) => invoice.id)
      )
    );
  const byInvoice = new Map<string, InvoiceLine[]>();
  for (const l of lines) {
    const list = byInvoice.get(l.invoiceId) ?? [];
    list.push(l);
    byInvoice.set(l.invoiceId, list);
  }

  const foreignCreditIds = docs
    .filter(
      ({ invoice }) =>
        invoice.invoiceType === "credit_note" && isForeignCurrency(invoice.currency, baseCurrency)
    )
    .map(({ invoice }) => invoice.id);
  const postedRemainderVat = new Map<string, number>();
  const postedRemainderNet = new Map<string, Map<Vat201Family, number>>();
  if (foreignCreditIds.length) {
    // A final credit reverses the remaining posted base VAT and revenue, which can differ from
    // converting the printed amounts at the invoice rate because of earlier rounding. One grouped
    // read: posted VAT, and posted net per revenue account (classified with the posting's own
    // code-to-role mapping, `revenueRoleForCode`).
    const { rows } = await ledgerQueryable(tx).query(
      `SELECT je.source_id, a.code, a.type, a.is_vat_account, a.is_system_account,
              COALESCE(SUM(jl.debit - jl.credit), 0) AS net
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id
         JOIN accounts a ON a.id = jl.account_id AND a.company_id = je.company_id
        WHERE je.company_id = $1 AND je.source = 'invoice' AND je.source_id = ANY($2::uuid[])
          AND (je.memo_key IN ('creditNoteReversal', 'creditNotePartial') OR je.memo_key IS NULL)
          AND je.status = 'posted' AND je.entry_kind <> 'reversal' AND je.reversed_by_entry_id IS NULL
          -- T-500: the realised-FX rounding line of a capped credit note is never a supply (keyed by
          -- line, not account: an invoice line may point its revenue at 4090).
          AND jl.line_key IS DISTINCT FROM 'realisedFxGain'
        GROUP BY je.source_id, a.code, a.type, a.is_vat_account, a.is_system_account`,
      [companyId, foreignCreditIds]
    );
    for (const row of rows) {
      if (!postedRemainderVat.has(row.source_id)) postedRemainderVat.set(row.source_id, 0);
      if (row.is_vat_account && row.code === SALES_CODES.VAT_OUTPUT) {
        postedRemainderVat.set(
          row.source_id,
          (postedRemainderVat.get(row.source_id) ?? 0) + fils(row.net)
        );
      } else if (row.type === "income") {
        const family =
          POSTED_ROLE_FAMILY[revenueRoleForCode(String(row.code), row.is_system_account === true)];
        const byFamily = postedRemainderNet.get(row.source_id) ?? new Map<Vat201Family, number>();
        byFamily.set(family, (byFamily.get(family) ?? 0) + fils(row.net));
        postedRemainderNet.set(row.source_id, byFamily);
      }
    }
  }

  const foreignInvoiceIds = docs
    .filter(
      ({ invoice }) =>
        invoice.invoiceType !== "credit_note" && isForeignCurrency(invoice.currency, baseCurrency)
    )
    .map(({ invoice }) => invoice.id);
  const postedInvoiceNet = new Map<string, Map<Vat201Family, number>>();
  if (foreignInvoiceIds.length) {
    // A foreign-currency invoice (or debit note) posts one toBase(bucket, rate) per revenue-account
    // bucket. When std and RC lines share one account the bucket is combined (toBase(std+rc, rate));
    // when they use different accounts each bucket is rounded independently. Querying the actual
    // posted credit amounts gives the correct Box 1 whatever the layout, without duplicating the
    // bucket computation here. income-account filter: skip AR, VAT payable, etc.
    const { rows: invRows } = await ledgerQueryable(tx).query(
      `SELECT je.source_id, a.code, a.is_system_account,
              COALESCE(SUM(jl.credit - jl.debit), 0) AS net
         FROM journal_entries je
         JOIN journal_lines jl ON jl.entry_id = je.id
         JOIN accounts a ON a.id = jl.account_id AND a.company_id = je.company_id
        WHERE je.company_id = $1 AND je.source = 'invoice' AND je.source_id = ANY($2::uuid[])
          AND (je.memo_key IN ('salesInvoice', 'debitNote') OR je.memo_key IS NULL)
          AND je.status = 'posted' AND je.entry_kind <> 'reversal' AND je.reversed_by_entry_id IS NULL
          AND a.type = 'income'
        GROUP BY je.source_id, a.code, a.is_system_account`,
      [companyId, foreignInvoiceIds]
    );
    for (const row of invRows) {
      const family =
        POSTED_ROLE_FAMILY[revenueRoleForCode(String(row.code), row.is_system_account === true)];
      if (!family) continue;
      const byFamily = postedInvoiceNet.get(row.source_id) ?? new Map<Vat201Family, number>();
      byFamily.set(family, (byFamily.get(family) ?? 0) + fils(row.net));
      postedInvoiceNet.set(row.source_id, byFamily);
    }
  }

  for (const { invoice: inv, taxPoint } of docs) {
    const type: VatSourceType =
      inv.invoiceType === "credit_note"
        ? "credit_note"
        : inv.invoiceType === "debit_note"
          ? "debit_note"
          : "invoice";
    if (inv.customerTrn && eliminateTrns.has(inv.customerTrn.trim())) {
      excluded.intraGroup.push({ sourceType: type, sourceId: inv.id, reference: inv.number });
      continue;
    }
    const docLines = byInvoice.get(inv.id) ?? [];
    if (docLines.length === 0) continue;
    if (type === "credit_note") counts.creditNotes += 1;
    else if (type === "debit_note") counts.debitNotes += 1;
    else counts.invoices += 1;

    const rate = rateText(inv.currency, inv.exchangeRate, baseCurrency);
    if (!rate) {
      issues.push({
        code: "NO_EXCHANGE_RATE",
        message: `Invoice ${inv.number} is in ${inv.currency} with no exchange rate`,
        documentType: type,
        documentId: inv.id,
        reference: inv.number,
      });
      continue;
    }
    const totals = totalsForStoredDocument(inv, docLines);
    const sign = type === "credit_note" ? -1 : 1;
    // Net per VAT 201 family, in document fils. invoice_lines.net_amount (after line and
    // allocated document discount, W3-A) wins over the recomputed net.
    const netByFamily = new Map<Vat201Family, number>();
    totals.lines.forEach((lt, i) => {
      const stored = docLines[i]?.netAmount;
      // S1 (R07-15): a profit-margin scheme line reports only its VAT-exclusive margin in Box 1.
      const net =
        lt.marginFils !== null
          ? Math.abs(lt.marginFils)
          : stored !== null && stored !== undefined
            ? Math.abs(fils(stored))
            : Math.abs(lt.netFils);
      const fam = classifySupply({
        supplyType: docLines[i]?.vatSupplyType,
        vatRate: docLines[i]?.vatRate,
        reverseCharge: inv.reverseCharge,
      }).vat201Family;
      netByFamily.set(fam, (netByFamily.get(fam) ?? 0) + net);
    });
    const hasMarginScheme = totals.lines.some((lt) => lt.marginFils !== null);
    // Single pass: collect the set of VAT 201 families and accumulate per-family doc base
    // (document fils converted to base currency). Uses per-line resolved family so explicit
    // reverse_charge supply types on lines are caught even when inv.reverseCharge is unset.
    // stdDocBase and rcDocBase are used in the mixed-doc proportional split below.
    let hasRcLines = false;
    let hasStandardLines = false;
    let stdDocBase = 0;
    let rcDocBase = 0;
    for (let li = 0; li < totals.lines.length; li++) {
      const lt = totals.lines[li];
      const dl = docLines[li];
      const fam = classifySupply({
        supplyType: dl?.vatSupplyType,
        vatRate: dl?.vatRate,
        reverseCharge: inv.reverseCharge,
      }).vat201Family;
      if (fam === "reverse_charge") {
        hasRcLines = true;
        const lineNetFils =
          lt.marginFils !== null
            ? Math.abs(lt.marginFils)
            : dl?.netAmount !== null && dl?.netAmount !== undefined
              ? Math.abs(fils(dl.netAmount))
              : Math.abs(lt.netFils);
        rcDocBase += toBaseFils(lineNetFils, rate);
      } else if (fam === "standard") {
        hasStandardLines = true;
        const lineNetFils =
          lt.marginFils !== null
            ? Math.abs(lt.marginFils)
            : dl?.netAmount !== null && dl?.netAmount !== undefined
              ? Math.abs(fils(dl.netAmount))
              : Math.abs(lt.netFils);
        stdDocBase += toBaseFils(lineNetFils, rate);
      }
    }
    // VAT override: margin VAT is on the VAT-exclusive margin only.
    // For mixed docs the standard portion still carries VAT, so we use the posted remainder
    // unconditionally (pure RC has no posted VAT — postedRemainderVat returns 0 for it).
    const postedVat = !hasMarginScheme ? postedRemainderVat.get(inv.id) : undefined;
    const vatBase = postedVat ?? toBaseFils(totals.vatFils, rate);
    // Net override: apply the GL remainder per tax family, adjusted for the document's mix.
    // Source of rawPostedNet:
    //   - CN:      postedRemainderNet — debit-side of creditNoteReversal/creditNotePartial JEs
    //              (SUM debit−credit); OR je.memo_key IS NULL for legacy pre-0131 entries.
    //   - Invoice: postedInvoiceNet   — credit-side of salesInvoice/debitNote JEs (SUM credit−debit);
    //              OR je.memo_key IS NULL for legacy pre-0131 entries.
    // In both cases rawPostedNet["standard"] holds the combined GL amount for all income accounts
    // that classify as standard_sales (accounts 4010, 4020, etc.), regardless of bucket layout.
    // The block below applies three adjustments:
    // - Pure RC (all lines reverse_charge): standard entry came entirely from RC lines; remap
    //   standard→reverse_charge so credits absorb rounding in the correct family.
    // - Mixed standard+RC on standard_sales accounts only: rawPostedNet["standard"] bundles both
    //   families; split proportionally using this doc's per-family doc base (stdDocBase / rcDocBase)
    //   so stdGL + rcGL = totalGL. Guard: skip if zero_rated/exempt/out_of_scope already allocated.
    // - Margin lines: taxable base is the VAT-exclusive margin; strip standard so the GL revenue
    //   (which includes purchase cost) is not used. Zero-rated / exempt families are kept.
    // After the block, the GL-classification cleanup (below) removes line-level families absent from
    // postedNet to prevent double-counting when a line's vatSupplyType disagrees with its GL account
    // (e.g. a standard-rated line posted to a zero_rated_sales account).
    const rawPostedNet = postedRemainderNet.get(inv.id) ?? postedInvoiceNet.get(inv.id);
    let postedNet: Map<Vat201Family, number> | undefined;
    if (rawPostedNet) {
      let mapped: Map<Vat201Family, number> = rawPostedNet;
      if (hasMarginScheme) {
        mapped = new Map([...mapped].filter(([f]) => f !== "standard"));
      }
      if (hasRcLines) {
        if (!hasStandardLines) {
          // Pure RC: safe to remap standard→reverse_charge.
          mapped = new Map(
            [...mapped].map(
              ([f, v]) => [f === "standard" ? "reverse_charge" : f, v] as [Vat201Family, number]
            )
          );
        } else if (
          !mapped.has("zero_rated") &&
          !mapped.has("exempt") &&
          !mapped.has("out_of_scope")
        ) {
          // Mixed std+RC, all on standard_sales accounts: rawPostedNet["standard"] bundles
          // both families; split proportionally using per-doc doc base.
          const totalGL = mapped.get("standard") ?? 0;
          const totalDocBase = stdDocBase + rcDocBase;
          if (totalGL > 0 && totalDocBase > 0) {
            const rcGL = Math.round((totalGL * rcDocBase) / totalDocBase);
            const stdGL = totalGL - rcGL;
            const others = new Map([...mapped].filter(([f]) => f !== "standard"));
            mapped = new Map<Vat201Family, number>([
              ...others,
              ["standard", stdGL],
              ["reverse_charge", rcGL],
            ]);
          } else {
            // Fallback: discard to avoid overcounting if GL entry is 0 or no doc base.
            mapped = new Map([...mapped].filter(([f]) => f !== "standard"));
          }
        }
        // else: mixed with non-standard revenue accounts. GL families already per-account;
        // the GL-classification cleanup removes line-level families not in postedNet.
      }
      postedNet = mapped.size > 0 ? mapped : undefined;
    }
    // GL classification wins: when rawPostedNet is available, remove line-level families
    // absent from postedNet so each revenue amount is reported in exactly one Box (the one
    // matching the posted account code, not the line's vatSupplyType). Applies to both
    // invoices and CNs. Exception: "standard" is kept for margin-scheme docs because it
    // represents the VAT-exclusive margin, which the GL standard entry doesn't carry.
    if (postedNet) {
      for (const family of [...netByFamily.keys()]) {
        if (family === "standard" && hasMarginScheme) continue;
        if (!postedNet.has(family)) netByFamily.delete(family);
      }
    }
    if (postedNet) {
      for (const [family, net] of postedNet) {
        if (net !== 0 && !netByFamily.has(family)) netByFamily.set(family, 0);
      }
    }
    // Revenue can be allocated to another box while output VAT still belongs in Box 1.
    // This also covers a final zero-rated credit that clears the last fil of posted VAT.
    if (vatBase !== 0 && !netByFamily.has("standard")) netByFamily.set("standard", 0);
    const emirate = normaliseEmirate(inv.placeOfSupplyEmirate);
    const needsEmirate = [...netByFamily].some(
      ([family, net]) =>
        familyNeedsEmirate(family) && (net !== 0 || (family === "standard" && vatBase !== 0))
    );
    if (needsEmirate && !emirate) {
      issues.push({
        code: "EMIRATE_MISSING",
        message: `${inv.number}: place-of-supply emirate is missing`,
        documentType: type,
        documentId: inv.id,
        reference: inv.number,
      });
      continue;
    }
    for (const [family, netDoc] of netByFamily) {
      const netBase = postedNet?.get(family) ?? toBaseFils(netDoc, rate);
      if (family === "out_of_scope") {
        excluded.outOfScopeFils += sign * netBase;
        excluded.outOfScope.push({
          sourceType: type,
          sourceId: inv.id,
          reference: inv.number,
          netFils: sign * netBase,
        });
        continue;
      }
      const vat = family === "standard" ? vatBase : 0;
      const delta = salesDelta(family, emirate, sign * netBase, sign * vat);
      // T-634: an AED invoice of a foreign-books company reports its own AED amounts.
      const aedBoxes =
        String(inv.currency ?? "").toUpperCase() === VAT_FILING_CURRENCY &&
        rate !== "1" &&
        (netDoc !== 0 || netBase === 0)
          ? salesDelta(
              family,
              emirate,
              sign * netDoc,
              sign * (family === "standard" ? Math.abs(totals.vatFils) : 0)
            )
          : undefined;
      push({
        sourceType: type,
        sourceId: inv.id,
        reference: inv.number,
        date: taxPoint,
        counterparty: inv.customerName,
        counterpartyTrn: inv.customerTrn ?? null,
        emirate: familyNeedsEmirate(family) ? emirate : null,
        family,
        boxes: delta,
        ...(aedBoxes ? { aedBoxes } : {}),
        category: "sales",
        inLedger: true,
      });
    }
  }
}

// ─── Purchases: bills, vendor debit notes ────────────────────────────────

async function tableExists(name: string, tx?: LedgerTx): Promise<boolean> {
  const { rows } = await ledgerQueryable(tx).query(`SELECT to_regclass($1) AS t`, [
    `public.${name}`,
  ]);
  return !!rows[0]?.t;
}

function attributionOf(v: unknown): InputVatAttribution {
  return v === "taxable" || v === "exempt" ? v : "residual";
}

/**
 * Box 6 amount of an import bill (base fils): customs value + duty from the declaration when
 * recorded; otherwise the value implied by the import VAT customs assessed (VAT / 5%); the
 * invoice net only when neither is known.
 */
function importValueFils(
  b: { customs_value?: unknown; customs_duty_amount?: unknown },
  subtotalBase: number,
  vatBase: number
): number {
  const customs = fils(b.customs_value);
  if (customs > 0) return customs + fils(b.customs_duty_amount);
  if (vatBase > 0) return vatBase * 20;
  return subtotalBase;
}

async function columnExists(table: string, column: string, tx?: LedgerTx): Promise<boolean> {
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT 1 FROM information_schema.columns
      WHERE table_schema = 'public' AND table_name = $1 AND column_name = $2`,
    [table, column]
  );
  return rows.length > 0;
}

/**
 * T-1091: ids of bills that mix reverse-charge lines with other lines, store recoverable base 0
 * and whose live posted journal has no line on a VAT account (posted while the company was not
 * VAT registered). A fully blocked registered bill also stores 0 but keeps its 2020 line, so only
 * the journal tells them apart. One company-scoped read, only for candidate bills, on the bill's
 * current entry (never a reversal or a reversed one); VAT accounts as `loadVatAccounts` finds them.
 * Only the return passes use this set. The T-555 information pass (`informationOnly`) deliberately
 * skips the rule: it reports the most that might be claimable on bills that are off this return,
 * so the warning words its input VAT as "up to".
 */
async function rcBillsWithoutPostedVat(
  companyId: string,
  bills: Array<{
    id?: unknown;
    recoverable_vat_base?: unknown;
    is_import?: boolean | null;
    reverse_charge?: boolean | null;
  }>,
  byBill: Map<
    string,
    Array<{ vat_amount?: unknown; reverse_charge?: unknown; vat_supply_type?: unknown }>
  >,
  tx?: LedgerTx
): Promise<Set<string>> {
  const candidates = bills
    .filter(
      (b) =>
        b.recoverable_vat_base !== null &&
        b.recoverable_vat_base !== undefined &&
        fils(b.recoverable_vat_base) === 0 &&
        !b.is_import &&
        !isBillWideReverseCharge(b.reverse_charge, b.is_import) &&
        (byBill.get(String(b.id)) ?? []).some(
          (l) =>
            fils(l.vat_amount) > 0 &&
            (l.reverse_charge === true || l.vat_supply_type === "reverse_charge")
        )
    )
    .map((b) => String(b.id));
  if (candidates.length === 0) return new Set();
  const vatAccountIds = (await loadVatAccounts(companyId, tx)).map((a) => a.id);
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT je.source_id,
            bool_or(jl.account_id = ANY($3::uuid[])) AS has_vat_line
       FROM journal_entries je
       JOIN journal_lines jl ON jl.entry_id = je.id
      WHERE je.company_id = $1 AND je.source = 'bill' AND je.source_id = ANY($2::uuid[])
        AND je.status = 'posted' AND je.entry_kind <> 'reversal' AND je.reversed_by_entry_id IS NULL
      GROUP BY je.source_id`,
    [companyId, candidates, vatAccountIds]
  );
  return new Set(rows.filter((r) => r.has_vat_line !== true).map((r) => String(r.source_id)));
}

async function collectBills(
  companyId: string,
  from: string,
  to: string,
  eliminateTrns: Set<string>,
  push: (c: VatContribution) => void,
  excluded: VatComputation["excluded"],
  counts: Record<string, number>,
  tx?: LedgerTx,
  /**
   * T-555 information pass only (never a return): a pre-registration bill stores recoverable
   * base 0 because the company was unregistered on its date (T-1069), so the warning reads its
   * VAT from the bill percentage instead. A bill-level percentage of 0 still reports nothing.
   * Category rules were not evaluated at posting for such a bill, so a category-blocked one is
   * reported too (the warning says "may be claimable").
   */
  informationOnly = false
) {
  const baseCurrency = await loadBaseCurrency(companyId, tx);
  if (!(await tableExists("vendor_bills", tx))) return;
  const a1Columns = (await columnExists("vendor_bills", "customs_value", tx))
    ? ", b.customs_value, b.customs_duty_amount, b.input_vat_attribution"
    : "";
  const { rows: bills } = await ledgerQueryable(tx).query(
    `SELECT b.id, b.vendor_name,
            COALESCE(NULLIF(TRIM(b.vendor_trn), ''), NULLIF(TRIM(v.trn), '')) AS vendor_trn,
            b.bill_number, b.bill_date, b.currency, b.exchange_rate,
            b.subtotal, b.vat_amount, b.reverse_charge, COALESCE(b.is_import, false) AS is_import,
            COALESCE(b.designated_zone, false) AS designated_zone,
            COALESCE(b.recoverable_vat_percent, 100) AS recoverable_pct,
            b.recoverable_vat_base ${a1Columns}
       FROM vendor_bills b
       LEFT JOIN vendors v ON v.id = b.vendor_id AND v.company_id = b.company_id
      WHERE b.company_id = $1
        AND b.bill_date::date >= $2::date AND b.bill_date::date <= $3::date
        AND b.status NOT IN ('draft','pending','void','cancelled','rejected')`,
    [companyId, from, to]
  );
  if (bills.length === 0) return;
  const { rows: lines } = await ledgerQueryable(tx).query(
    `SELECT bill_id, amount, COALESCE(vat_amount, 0) AS vat_amount,
            COALESCE(vat_supply_type, 'standard_rated') AS vat_supply_type,
            COALESCE(reverse_charge, false) AS reverse_charge
       FROM bill_line_items WHERE bill_id = ANY($1::uuid[])`,
    [bills.map((b) => b.id)]
  );
  const byBill = new Map<string, typeof lines>();
  for (const l of lines) {
    const list = byBill.get(l.bill_id) ?? [];
    list.push(l);
    byBill.set(l.bill_id, list);
  }
  const unpostedRcBills = await rcBillsWithoutPostedVat(companyId, bills, byBill, tx);
  for (const b of bills) {
    const ref = b.bill_number || String(b.id).slice(0, 8);
    if (b.vendor_trn && eliminateTrns.has(String(b.vendor_trn).trim())) {
      excluded.intraGroup.push({ sourceType: "bill", sourceId: b.id, reference: ref });
      continue;
    }
    counts.bills += 1;
    const bookRate = rateText(b.currency, b.exchange_rate, baseCurrency) ?? "1";
    const bookVatBase = toBaseFils(fils(b.vat_amount), bookRate);
    const emit = (rate: string, out: (c: VatContribution) => void): void => {
      const pct = Number(b.recoverable_pct);
      const vatDoc = fils(b.vat_amount);
      const vatBase = toBaseFils(vatDoc, rate);
      // S2 (R05-28): bill posting stores the recoverable input VAT after the vat-recovery category
      // rules (blocked entertainment / personal-use vehicle VAT); it wins over the bill percentage.
      // recoverable_vat_base is stored in the functional currency: for the AED pass of an AED
      // document (T-634) the same recoverable share is applied to the AED VAT.
      const ruleRecoverable =
        b.recoverable_vat_base === null ||
        b.recoverable_vat_base === undefined ||
        (informationOnly && fils(b.recoverable_vat_base) === 0 && pct > 0)
          ? null
          : rate === bookRate
            ? Math.min(vatBase, Math.max(0, fils(b.recoverable_vat_base)))
            : bookVatBase === 0
              ? 0
              : Math.min(
                  vatBase,
                  Math.round((Math.max(0, fils(b.recoverable_vat_base)) * vatBase) / bookVatBase)
                );
      const recoverableTotal = ruleRecoverable ?? recoverableShare(vatBase, pct);
      /** Recoverable part of `partVat` (a slice of vatBase), consistent with recoverableTotal. */
      const recoverableOf = (partVat: number) =>
        ruleRecoverable === null
          ? recoverableShare(partVat, pct)
          : vatBase === 0
            ? 0
            : Math.round((ruleRecoverable * partVat) / vatBase);
      const base = {
        sourceType: "bill" as const,
        sourceId: b.id,
        reference: ref,
        date: isoOf(b.bill_date),
        counterparty: b.vendor_name ?? null,
        counterpartyTrn: b.vendor_trn ?? null,
        emirate: null,
        family: "purchase" as const,
        category: "purchases" as const,
        inLedger: true,
        attribution: attributionOf(b.input_vat_attribution),
      };
      const subtotalBase = toBaseFils(fils(b.subtotal), rate);
      if (b.is_import) {
        // A1 (M7): Box 6 reports the value on which customs assessed import VAT (FDL 8/2017
        // Art. 38: customs value + duty), not the supplier's invoice net.
        out({
          ...base,
          boxes: purchaseDelta(
            "import",
            importValueFils(b, subtotalBase, vatBase),
            vatBase,
            recoverableTotal
          ),
        });
        return;
      }
      if (isBillWideReverseCharge(b.reverse_charge, b.is_import)) {
        out({
          ...base,
          boxes: purchaseDelta("reverse_charge", subtotalBase, vatBase, recoverableTotal),
        });
        return;
      }
      const billLines = byBill.get(b.id) ?? [];
      const lineVat = billLines.map((line) => ({
        vatFils: fils(line.vat_amount),
        reverse_charge: line.reverse_charge === true,
        vat_supply_type: line.vat_supply_type,
      }));
      const legacy = isLegacyBill(vatDoc, lineVat);
      if (
        billLines.length === 0 ||
        hasHeaderOnlyBillVat(
          vatDoc,
          lineVat.map((line) => line.vatFils)
        )
      ) {
        // For historical bills without line VAT, classify the whole subtotal from the header.
        const kind = purchaseKindFor({ vatFils: vatDoc, designatedZone: b.designated_zone });
        out({ ...base, boxes: purchaseDelta(kind, subtotalBase, vatBase, recoverableTotal) });
        return;
      }
      // Line-level: reverse-charge lines -> Box 3/10, VAT-bearing standard lines -> Box 9.
      let rcNet = 0;
      let rcVat = 0;
      let stdNet = 0;
      let stdVat = 0;
      for (const l of billLines) {
        const lv = fils(l.vat_amount);
        const kind = purchaseKindFor({
          supplyType: l.vat_supply_type,
          vatFils: lv,
          reverseCharge: l.reverse_charge || (!legacy && l.vat_supply_type === "reverse_charge"),
          designatedZone: b.designated_zone,
        });
        if (kind === "reverse_charge") {
          rcNet += fils(l.amount);
          rcVat += lv;
        } else if (kind === "standard") {
          stdNet += fils(l.amount);
          stdVat += lv;
        }
      }
      const rcVatBase = toBaseFils(rcVat, rate);
      const stdVatBase = vatBase - rcVatBase;
      // T-1091: a mixed bill posted before registration stored base 0 for its supplier VAT and
      // has no VAT line in its journal. A stored 0 would split pro rata and drop the reverse-charge
      // reclaim too, so the reverse-charge part gets the same share as a reverse-charge-only bill
      // and the supplier-VAT part stays 0.
      const unposted = !informationOnly && unpostedRcBills.has(b.id);
      const rcRecoverable = unposted ? recoverableShare(rcVatBase, pct) : recoverableOf(rcVatBase);
      if (rcNet !== 0 || rcVat !== 0) {
        out({
          ...base,
          boxes: purchaseDelta("reverse_charge", toBaseFils(rcNet, rate), rcVatBase, rcRecoverable),
        });
      }
      if (stdNet !== 0 || stdVat !== 0) {
        // Recoverable split mirrors bill posting: % of the whole bill VAT, less the RC share.
        const stdRecoverable = unposted ? 0 : recoverableTotal - rcRecoverable;
        out({
          ...base,
          boxes: purchaseDelta("standard", toBaseFils(stdNet, rate), stdVatBase, stdRecoverable),
        });
      }
    };
    // T-634: an AED document of a foreign-books company is filed at its own AED figures, not
    // converted into the functional currency and back at another rate.
    if (String(b.currency ?? "").toUpperCase() === VAT_FILING_CURRENCY && bookRate !== "1") {
      const booked: VatContribution[] = [];
      const aed: VatContribution[] = [];
      emit(bookRate, (c) => booked.push(c));
      emit("1", (c) => aed.push(c));
      booked.forEach((c, i) => push(aed[i] ? { ...c, aedBoxes: aed[i].boxes } : c));
    } else {
      emit(bookRate, push);
    }
  }
}

async function collectVendorDebitNotes(
  companyId: string,
  from: string,
  to: string,
  eliminateTrns: Set<string>,
  push: (c: VatContribution) => void,
  excluded: VatComputation["excluded"],
  counts: Record<string, number>,
  tx?: LedgerTx
) {
  const baseCurrency = await loadBaseCurrency(companyId, tx);
  if (!(await tableExists("vendor_debit_notes", tx))) return;
  const hasTreatment = await columnExists("vendor_debit_notes", "vat_treatment", tx);
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT n.id, n.vendor_name, n.debit_note_number, n.note_date, n.currency, n.exchange_rate,
            n.subtotal, n.vat_amount, COALESCE(NULLIF(TRIM(b.vendor_trn), ''), NULLIF(TRIM(v.trn), '')) AS vendor_trn
            ${hasTreatment ? ", n.vat_treatment, n.recoverable_vat_amount, b.input_vat_attribution" : ""}
       FROM vendor_debit_notes n
       LEFT JOIN vendor_bills b ON b.id = n.bill_id AND b.company_id = n.company_id
       LEFT JOIN vendors v ON v.id = n.vendor_id AND v.company_id = n.company_id
      WHERE n.company_id = $1 AND n.status <> 'void'
        AND n.note_date::date >= $2::date AND n.note_date::date <= $3::date`,
    [companyId, from, to]
  );
  for (const n of rows) {
    // T-470: a debit note against an intra-group supplier is eliminated exactly like its bill.
    if (n.vendor_trn && eliminateTrns.has(String(n.vendor_trn).trim())) {
      excluded.intraGroup.push({
        sourceType: "vendor_debit_note",
        sourceId: n.id,
        reference: n.debit_note_number,
      });
      continue;
    }
    const bookRate = rateText(n.currency, n.exchange_rate, baseCurrency) ?? "1";
    const build = (rate: string): VatContribution | null => {
      const vat = toBaseFils(fils(n.vat_amount), rate);
      if (vat === 0) return null;
      const net = toBaseFils(fils(n.subtotal), rate);
      // A1 (C2): the note mirrors its bill. Legacy rows (no treatment) reversed the full VAT.
      const recoverable =
        n.recoverable_vat_amount === null || n.recoverable_vat_amount === undefined
          ? vat
          : Math.min(vat, toBaseFils(fils(n.recoverable_vat_amount), rate));
      const kind = n.vat_treatment === "reverse_charge" ? "reverse_charge" : "standard";
      if (kind === "standard" && recoverable === 0) return null; // blocked VAT: never in Box 9
      return {
        sourceType: "vendor_debit_note",
        sourceId: n.id,
        reference: n.debit_note_number,
        date: isoOf(n.note_date),
        counterparty: n.vendor_name ?? null,
        counterpartyTrn: n.vendor_trn ? String(n.vendor_trn).trim() || null : null,
        emirate: null,
        family: "purchase",
        boxes: purchaseDelta(kind, -net, -vat, -recoverable),
        category: "purchases",
        inLedger: true,
        attribution: attributionOf(n.input_vat_attribution),
      };
    };
    const booked = build(bookRate);
    if (!booked) continue;
    counts.vendorDebitNotes += 1;
    // T-634: an AED debit note mirrors its AED bill at the document's own AED amounts.
    const aed =
      String(n.currency ?? "").toUpperCase() === VAT_FILING_CURRENCY && bookRate !== "1"
        ? build("1")
        : null;
    push(aed ? { ...booked, aedBoxes: aed.boxes } : booked);
  }
}

// ─── Receipts ────────────────────────────────────────────────────────────

async function collectReceipts(
  companyId: string,
  from: string,
  to: string,
  eliminateTrns: Set<string>,
  push: (c: VatContribution) => void,
  counts: Record<string, number>,
  tx?: LedgerTx
) {
  const baseCurrency = await loadBaseCurrency(companyId, tx);
  const hasTreatments = await tableExists("receipt_vat_treatments", tx);
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT r.id, r.merchant, r.supplier_trn, COALESCE(r.date, r.created_at) AS d, r.amount,
            r.vat_amount, r.currency, r.exchange_rate, r.reverse_charge, r.lines
            ${hasTreatments ? ", t.supply_type AS t_supply, t.vat_base AS t_vat, t.recoverable_vat AS t_rec, t.net_base AS t_net, t.receipt_id AS t_id" : ""}
       FROM receipts r
       ${hasTreatments ? "LEFT JOIN receipt_vat_treatments t ON t.receipt_id = r.id" : ""}
      WHERE r.company_id = $1 AND r.posted = true
        AND COALESCE(r.date, r.created_at)::date >= $2::date
        AND COALESCE(r.date, r.created_at)::date <= $3::date`,
    [companyId, from, to]
  );
  for (const r of rows) {
    if (isEliminatedTrn(r.supplier_trn, eliminateTrns)) continue;
    const bookRate = rateText(r.currency, r.exchange_rate, baseCurrency) ?? "1";
    const split: Array<{ amount: unknown; vatAmount?: unknown }> =
      Array.isArray(r.lines) && r.lines.length > 0
        ? r.lines
        : [{ amount: r.amount, vatAmount: r.vat_amount }];
    // Mirror receipt posting: each component converted on its own.
    const sums = (rate: string) => {
      let net = 0;
      let vat = 0;
      for (const c of split) {
        net += toBaseFils(fils(c.amount), rate);
        vat += toBaseFils(fils(c.vatAmount ?? 0), rate);
      }
      return { net, vat };
    };
    const book = sums(bookRate);
    const build = (rate: string): VatContribution | null => {
      const cur = sums(rate);
      let netBase = cur.net;
      let vatBase = cur.vat;
      let recoverable = vatBase;
      let supplyType: string = "standard_rated";
      if (r.t_id) {
        if (rate === bookRate) {
          vatBase = fils(r.t_vat);
          recoverable = fils(r.t_rec);
          netBase = fils(r.t_net) || netBase;
        } else {
          // The treatment row is stored in the functional currency: scale it to the AED
          // document by the same ratio (document amount / booked amount) for T-634. The multiply
          // comes first so there is a single rounding, exact while value * cur stays below 2^53
          // (T-728, like the bill path).
          vatBase = scaleTreatmentFils(fils(r.t_vat), cur.vat, book.vat);
          recoverable = Math.min(vatBase, scaleTreatmentFils(fils(r.t_rec), cur.vat, book.vat));
          netBase = scaleTreatmentFils(fils(r.t_net), cur.net, book.net) || netBase;
        }
        supplyType = r.t_supply || supplyType;
      }
      const kind = purchaseKindFor({
        supplyType,
        vatFils: vatBase,
        reverseCharge: r.reverse_charge,
      });
      if (kind === "not_reportable") return null;
      return {
        sourceType: "receipt",
        sourceId: r.id,
        reference: r.merchant ?? null,
        date: isoOf(r.d),
        counterparty: r.merchant ?? null,
        counterpartyTrn: r.supplier_trn ?? null,
        emirate: null,
        family: "purchase",
        boxes: purchaseDelta(kind, netBase, vatBase, recoverable),
        category: "receipts",
        inLedger: true,
      };
    };
    const booked = build(bookRate);
    if (!booked) continue;
    counts.receipts += 1;
    // T-634: an AED receipt of a foreign-books company is filed at its own AED amounts.
    const aed =
      String(r.currency ?? "").toUpperCase() === VAT_FILING_CURRENCY && bookRate !== "1"
        ? build("1")
        : null;
    push(aed ? { ...booked, aedBoxes: aed.boxes } : booked);
  }
}

// ─── Expense claims (T-592) ──────────────────────────────────────────────

/**
 * An approved expense claim posts Dr expense / Dr 1050 (recoverable input VAT) / Cr 2045 with
 * journal source 'expense_claim'. The recoverable VAT is exactly the input-VAT debit of that
 * entry (it is zero for a company that is not VAT registered or an item without a valid tax
 * invoice), so the return reads it from the entry; the Box 9 amount is the net of the claim
 * items whose VAT was recovered. A reversal of the approval (reject-approved) reports the negative amounts in its own period, so a
 * later-period reversal claws the VAT back there while the original stays in its own period.
 */
async function collectExpenseClaims(
  companyId: string,
  from: string,
  to: string,
  push: (c: VatContribution) => void,
  issues: VatIssue[],
  counts: Record<string, number>,
  tx?: LedgerTx
) {
  const vatAccounts = (await loadVatAccounts(companyId, tx)).filter((a) => a.vatType === "input");
  if (vatAccounts.length === 0) return;
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT c.id, je.id AS entry_id, c.claim_number, to_char(je.date, 'YYYY-MM-DD') AS d,
            (je.entry_kind = 'reversal') AS is_reversal,
            (SELECT COALESCE(SUM(ROUND(jl.debit * 100) - ROUND(jl.credit * 100)), 0)
               FROM journal_lines jl
              WHERE jl.entry_id = je.id AND jl.account_id = ANY($4::uuid[])) AS vat_fils,
            -- T-2009: the net is chosen in code against the posted 1050 fils (a claim approved
            -- under T-748, or before the registration date was set or corrected, posted all items'
            -- VAT to 1050): net and VAT of the items eligible by date, and of all items with VAT.
            (SELECT COALESCE(SUM(ROUND(i.amount * 100)), 0)
               FROM expense_claim_items i
              WHERE i.claim_id = c.id AND i.vat_recoverable = true
                AND COALESCE(i.vat_amount, 0) > 0
                AND (co.tax_registration_date IS NULL
                     OR i.expense_date::date >= ((co.tax_registration_date + interval '4 hours')::date))
            ) AS elig_net_fils,
            (SELECT COALESCE(SUM(ROUND(i.vat_amount * 100)), 0)
               FROM expense_claim_items i
              WHERE i.claim_id = c.id AND i.vat_recoverable = true
                AND COALESCE(i.vat_amount, 0) > 0
                AND (co.tax_registration_date IS NULL
                     OR i.expense_date::date >= ((co.tax_registration_date + interval '4 hours')::date))
            ) AS elig_vat_fils,
            (SELECT COALESCE(SUM(ROUND(i.amount * 100)), 0)
               FROM expense_claim_items i
              WHERE i.claim_id = c.id AND i.vat_recoverable = true
                AND COALESCE(i.vat_amount, 0) > 0
            ) AS all_net_fils,
            (SELECT COALESCE(SUM(ROUND(i.vat_amount * 100)), 0)
               FROM expense_claim_items i
              WHERE i.claim_id = c.id AND i.vat_recoverable = true
                AND COALESCE(i.vat_amount, 0) > 0
            ) AS all_vat_fils
       FROM journal_entries je
       LEFT JOIN journal_entries orig
         ON orig.id = je.reversed_entry_id AND orig.company_id = je.company_id
       JOIN expense_claims c ON c.company_id = je.company_id
        AND c.id = CASE WHEN je.entry_kind = 'reversal' THEN orig.source_id ELSE je.source_id END
       JOIN companies co ON co.id = je.company_id
      WHERE je.company_id = $1
        AND je.date >= $2::date AND je.date <= $3::date
        AND je.status = 'posted'
        AND ((je.entry_kind <> 'reversal' AND je.source = 'expense_claim')
          OR (je.entry_kind = 'reversal' AND orig.source = 'expense_claim'))`,
    [companyId, from, to, vatAccounts.map((a) => a.id)]
  );
  const warned = new Set<string>();
  for (const r of rows) {
    const vatFils = Number(r.vat_fils);
    if (vatFils === 0) continue;
    // The posted 1050 fils (negated on a reversal row, so the pair picks the same net) decide
    // which item set was recovered.
    const posted = Math.abs(vatFils);
    let net = Number(r.all_net_fils);
    if (Number(r.elig_vat_fils) === posted) net = Number(r.elig_net_fils);
    else if (Number(r.all_vat_fils) !== posted && !warned.has(r.id)) {
      warned.add(r.id);
      issues.push({
        code: "EXPENSE_CLAIM_VAT_UNRECONCILED",
        severity: "warning",
        message: `Expense claim ${r.claim_number ?? r.id}: the input VAT posted to Input VAT 1050 does not match the claim's items, so its Box 9 amount uses the net of all items with VAT. Review the claim.`,
        documentType: "expense_claim",
        documentId: r.id,
        reference: r.claim_number ?? null,
      });
    }
    const netFils = r.is_reversal ? -net : net;
    counts.expenseClaims += r.is_reversal ? 0 : 1;
    push({
      sourceType: "expense_claim",
      sourceId: r.entry_id,
      reference: r.claim_number ?? null,
      date: r.d,
      counterparty: null,
      counterpartyTrn: null,
      emirate: null,
      family: "purchase",
      boxes: purchaseDelta("standard", netFils, vatFils, vatFils),
      category: "expense_claims",
      inLedger: true,
      ledgerSource: "expense_claim",
    });
  }
}

// ─── Fixed-asset disposals (W4-B dispose → source 'fixed_asset') ─────────

/**
 * A disposal for consideration is a supply by the business (W4-B disposeAsset posts Cr 2020
 * output VAT with journal source 'fixed_asset'). Reported at the disposal's recorded treatment:
 * standard-rated in the company's own emirate (the asset is supplied from its establishment),
 * zero-rated in Box 4, exempt in Box 5, out-of-scope nowhere. Disposals whose journal was
 * reversed are skipped; the GL side of 'fixed_asset' entries is reconciled under
 * "fixed_asset_disposals" (depreciation/capitalisation lines never touch VAT accounts).
 */
async function collectFixedAssetDisposals(
  companyId: string,
  from: string,
  to: string,
  company: VatCompanyConfig,
  push: (c: VatContribution) => void,
  issues: VatIssue[],
  counts: Record<string, number>,
  tx?: LedgerTx
) {
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT fa.id, fa.asset_name, fa.asset_number, fa.buyer_name, fa.buyer_trn,
            to_char(fa.disposal_date, 'YYYY-MM-DD') AS d, fa.disposal_amount, fa.disposal_vat,
            fa.disposal_vat_treatment, fa.disposal_entry_id
       FROM fixed_assets fa
       JOIN journal_entries je ON je.id = fa.disposal_entry_id AND je.company_id = fa.company_id
      WHERE fa.company_id = $1 AND fa.status = 'disposed'
        -- B1 (NH3): a disposal billed with a sales invoice is reported from the invoice.
        AND fa.disposal_invoice_id IS NULL
        AND fa.disposal_date >= $2::date AND fa.disposal_date <= $3::date
        AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL`,
    [companyId, from, to]
  );
  for (const r of rows) {
    const netFils = fils(r.disposal_amount);
    const vatFils = fils(r.disposal_vat);
    if (netFils === 0 && vatFils === 0) continue;
    const treatment: string = r.disposal_vat_treatment ?? (vatFils > 0 ? "standard" : "");
    const family: Vat201Family | null =
      treatment === "standard"
        ? "standard"
        : treatment === "zero_rated"
          ? "zero_rated"
          : treatment === "exempt"
            ? "exempt"
            : null;
    if (!family) continue; // out of scope (or legacy row without a treatment and no VAT)
    if (familyNeedsEmirate(family) && !company.emirate) {
      issues.push({
        code: "COMPANY_EMIRATE_MISSING",
        message:
          "Set the company's emirate: fixed-asset disposals are reported in the Box 1 row of the emirate the asset is supplied from.",
        documentType: "fixed_asset_disposal",
        documentId: r.id,
        reference: r.asset_number ?? r.asset_name ?? null,
      });
      continue;
    }
    counts.fixedAssetDisposals += 1;
    push({
      sourceType: "fixed_asset_disposal",
      sourceId: r.id,
      reference: r.asset_number ?? r.asset_name ?? null,
      date: r.d,
      counterparty: r.buyer_name ?? null,
      // T-471b: the buyer TRN recorded when the asset was disposed of (never a live contact lookup).
      counterpartyTrn: r.buyer_trn ?? null,
      emirate: familyNeedsEmirate(family) ? company.emirate : null,
      family,
      boxes: salesDelta(family, company.emirate, netFils, family === "standard" ? vatFils : 0),
      category: "fixed_asset_disposals",
      inLedger: true,
      ledgerSource: "fixed_asset",
    });
  }
}

/**
 * X4 (J3): recoverable input VAT paid with a capitalised fixed asset (fixed_assets.acquisition_vat,
 * Dr 1050 on the capitalisation entry) -> Box 9 standard-rated expenses, dated on the
 * capitalisation entry. T-608: a reversed capitalisation keeps its original in its own period and
 * reports the reversal entry as negative amounts in the reversal's period, so a later-period
 * reversal claws the VAT back there (the original period may be locked or filed).
 */
async function collectFixedAssetAcquisitions(
  companyId: string,
  from: string,
  to: string,
  push: (c: VatContribution) => void,
  counts: Record<string, number>,
  tx?: LedgerTx
) {
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT fa.id, je.id AS entry_id, fa.asset_name, fa.asset_number, fa.purchase_cost,
            fa.acquisition_vat, fa.supplier_name, fa.supplier_trn,
            (je.entry_kind = 'reversal') AS is_reversal,
            to_char(je.date, 'YYYY-MM-DD') AS d
       FROM journal_entries je
       JOIN fixed_assets fa ON fa.company_id = je.company_id
        AND (fa.capitalization_entry_id = je.id
             OR (je.entry_kind = 'reversal' AND fa.capitalization_entry_id = je.reversed_entry_id))
      WHERE je.company_id = $1 AND COALESCE(fa.acquisition_vat, 0) > 0
        AND je.date >= $2::date AND je.date <= $3::date
        AND je.status = 'posted'`,
    [companyId, from, to]
  );
  for (const r of rows) {
    const vatFils = fils(r.acquisition_vat);
    if (vatFils <= 0) continue;
    const sign = r.is_reversal ? -1 : 1;
    if (!r.is_reversal) counts.fixedAssetAcquisitions = (counts.fixedAssetAcquisitions ?? 0) + 1;
    push({
      sourceType: "fixed_asset_acquisition",
      // Originals keep the asset id (persisted by workpaper dedupe and FAF export); only the
      // reversal needs its own key.
      sourceId: r.is_reversal ? r.entry_id : r.id,
      reference: r.asset_number ?? r.asset_name ?? null,
      date: r.d,
      // T-471b: the supplier recorded when the asset was capitalised; a reversal carries the same.
      counterparty: r.supplier_name ?? null,
      counterpartyTrn: r.supplier_trn ?? null,
      emirate: null,
      family: "purchase",
      boxes: {
        box9ExpensesAmount: sign * fils(r.purchase_cost),
        box9ExpensesVat: sign * vatFils,
      },
      category: "fixed_asset_disposals",
      inLedger: true,
      ledgerSource: "fixed_asset",
    });
  }
}

// ─── Customer deposits / advances (A4: M1) ───────────────────────────────

/**
 * FDL 8/2017 Art. 25-26: VAT on an advance is due when it is received. A deposit reports its
 * net / VAT in the period of receipt (Box 1 of the company's emirate, or Box 4 / Box 5 for a
 * zero-rated / exempt supply). Applying it to the final invoice (or refunding it) reports the
 * same share negatively. An application offsets the full sale as soon as both VAT amounts are
 * reportable; a refund follows its own date.
 */
async function collectCustomerDeposits(
  companyId: string,
  from: string,
  to: string,
  push: (c: VatContribution) => void,
  counts: Record<string, number>,
  tx?: LedgerTx
) {
  if (!(await tableExists("customer_deposits", tx))) return;
  const familyOf = (t: string): Vat201Family | null =>
    t === "standard"
      ? "standard"
      : t === "zero_rated"
        ? "zero_rated"
        : t === "exempt"
          ? "exempt"
          : null;
  const received = await ledgerQueryable(tx).query(
    `SELECT d.id, d.number, d.customer_name, d.customer_trn, d.emirate, d.vat_treatment,
            d.net_amount, d.vat_amount, d.date::text AS d
       FROM customer_deposits d
       JOIN journal_entries je ON je.id = d.journal_entry_id AND je.company_id = d.company_id
      WHERE d.company_id = $1 AND d.date >= $2::date AND d.date <= $3::date
        AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL`,
    [companyId, from, to]
  );
  for (const r of received.rows) {
    const family = familyOf(r.vat_treatment);
    const emirate = normaliseEmirate(r.emirate);
    if (!family || (familyNeedsEmirate(family) && !emirate)) continue;
    counts.customerDeposits = (counts.customerDeposits ?? 0) + 1;
    push({
      sourceType: "customer_deposit",
      sourceId: r.id,
      reference: r.number ?? null,
      date: r.d,
      counterparty: r.customer_name ?? null,
      counterpartyTrn: r.customer_trn ?? null,
      emirate: familyNeedsEmirate(family) ? emirate : null,
      family,
      boxes: salesDelta(family, emirate, fils(r.net_amount), fils(r.vat_amount)),
      category: "customer_deposits",
      inLedger: true,
      ledgerSource: "customer_deposit",
    });
  }
  const consumptionDate = `CASE WHEN a.kind = 'apply' AND si.id IS NOT NULL
    THEN ${depositApplicationTaxDateSql(salesTaxPointSql("si"), "d")}
    ELSE ${localDateSql("a.date")} END`;
  const consumed = await ledgerQueryable(tx).query(
    `SELECT a.id, a.kind, a.amount, a.vat_amount, (${consumptionDate})::text AS d,
            d.number, d.customer_name, d.customer_trn, d.emirate, d.vat_treatment
       FROM customer_credit_allocations a
       JOIN customer_credits c ON c.id = a.credit_id AND c.company_id = a.company_id
                             AND c.source_type = 'deposit'
       JOIN customer_deposits d ON d.id = c.source_id AND d.company_id = a.company_id
       JOIN journal_entries je ON je.id = a.journal_entry_id AND je.company_id = a.company_id
       LEFT JOIN invoices si ON si.id = a.invoice_id AND si.company_id = a.company_id
      WHERE a.company_id = $1
        AND (${consumptionDate}) BETWEEN $2::date AND $3::date
        AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL`,
    [companyId, from, to]
  );
  for (const r of consumed.rows) {
    const family = familyOf(r.vat_treatment);
    const emirate = normaliseEmirate(r.emirate);
    if (!family || (familyNeedsEmirate(family) && !emirate)) continue;
    const vatFils = fils(r.vat_amount);
    const netFils = fils(r.amount) - vatFils;
    push({
      sourceType: "customer_deposit_applied",
      sourceId: r.id,
      reference: r.number ?? null,
      date: r.d,
      counterparty: r.customer_name ?? null,
      counterpartyTrn: r.customer_trn ?? null,
      emirate: familyNeedsEmirate(family) ? emirate : null,
      family,
      boxes: salesDelta(family, emirate, -netFils, -vatFils),
      category: "customer_deposits",
      inLedger: true,
      ledgerSource: "customer_deposit",
      memo: r.kind === "refund" ? "Deposit refunded" : "Deposit applied to the final invoice",
    });
  }
}

// ─── Bad-debt relief, return adjustments ─────────────────────────────────

async function collectBadDebtRelief(
  companyId: string,
  from: string,
  to: string,
  push: (c: VatContribution) => void,
  counts: Record<string, number>,
  tx?: LedgerTx
) {
  if (!(await tableExists("bad_debt_relief_claims", tx))) return;
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT c.id, c.invoice_id, c.claim_date::text AS claim_date, c.reversed_at::text AS reversed_at,
            c.emirate, c.vat_amount, i.number, i.customer_name, i.customer_trn,
            ${BAD_DEBT_RECOVERY_IN_LEDGER_SQL} AS recovery_in_ledger
       FROM bad_debt_relief_claims c JOIN invoices i ON i.id = c.invoice_id
       LEFT JOIN journal_entries last ON last.id = c.reversal_entry_id AND last.company_id = c.company_id
         AND last.source = 'vat_bad_debt_relief' AND last.source_id = c.id AND last.status = 'posted'
      WHERE c.company_id = $1
        AND ((c.claim_date >= $2::date AND c.claim_date <= $3::date)
          OR (c.reversed_at IS NOT NULL AND c.reversed_at >= $2::date AND c.reversed_at <= $3::date))`,
    [companyId, from, to]
  );
  for (const c of rows) {
    const emirate = normaliseEmirate(c.emirate);
    if (!emirate) continue;
    const key = `${EMIRATE_BOX_PREFIX[emirate]}Adj` as Vat201Key;
    const vat = fils(c.vat_amount);
    const common = {
      reference: c.number,
      counterparty: c.customer_name ?? null,
      counterpartyTrn: c.customer_trn ?? null,
      emirate,
      family: "adjustment" as const,
      category: "bad_debt_relief" as const,
      inLedger: true,
    };
    if (c.claim_date >= from && c.claim_date <= to) {
      counts.badDebtRelief += 1;
      push({
        ...common,
        sourceType: "bad_debt_relief",
        sourceId: c.id,
        date: c.claim_date,
        boxes: { [key]: -vat },
      });
    }
    if (!c.recovery_in_ledger && c.reversed_at && c.reversed_at >= from && c.reversed_at <= to) {
      push({
        ...common,
        sourceType: "bad_debt_relief_reversal",
        sourceId: c.id,
        date: c.reversed_at,
        boxes: { [key]: vat },
      });
    }
  }

  const { rows: recoveries } = await ledgerQueryable(tx).query(
    `SELECT je.id, c.emirate, i.number, i.customer_name, i.customer_trn,
            (je.date + interval '4 hours')::date::text AS d,
            ROUND((jl.credit - jl.debit) * 100)::bigint AS vat_fils
       FROM journal_entries je
       JOIN journal_lines jl ON jl.entry_id = je.id AND jl.system_vat
       JOIN bad_debt_relief_claims c
         ON c.id = je.source_id AND c.company_id = je.company_id
       JOIN invoices i ON i.id = c.invoice_id AND i.company_id = c.company_id
       LEFT JOIN journal_entries original
         ON original.id = je.reversed_entry_id AND original.company_id = je.company_id
      WHERE je.company_id = $1 AND je.source = 'vat_bad_debt_relief' AND je.status = 'posted'
        AND (je.reversed_entry_id = c.journal_entry_id
          OR split_part(COALESCE(original.idempotency_key, je.idempotency_key), ':', 3) = 'recover')
        AND (je.date + interval '4 hours')::date BETWEEN $2::date AND $3::date`,
    [companyId, from, to]
  );
  for (const recovery of recoveries) {
    const emirate = normaliseEmirate(recovery.emirate);
    if (!emirate) continue;
    const key = `${EMIRATE_BOX_PREFIX[emirate]}Adj` as Vat201Key;
    push({
      sourceType: "bad_debt_relief_reversal",
      sourceId: recovery.id,
      reference: recovery.number,
      counterparty: recovery.customer_name ?? null,
      counterpartyTrn: recovery.customer_trn ?? null,
      date: recovery.d,
      emirate,
      family: "adjustment",
      category: "bad_debt_relief",
      inLedger: true,
      boxes: { [key]: Number(recovery.vat_fils) },
    });
  }
}

export const RETURN_ADJUSTMENT_KINDS = [
  "tourist_refund",
  "import_adjustment",
  "output_correction",
  "input_correction",
  "voluntary_disclosure_output",
  "voluntary_disclosure_input",
] as const;
export type ReturnAdjustmentKind = (typeof RETURN_ADJUSTMENT_KINDS)[number];

/** Box mapping of a return adjustment (fils). Pure. */
export function returnAdjustmentDelta(
  kind: ReturnAdjustmentKind,
  emirate: Emirate | null,
  amountFils: number,
  vatFils: number
): BoxDelta {
  switch (kind) {
    case "tourist_refund":
      // Box 2 sits on the output side and reduces output tax: stored negative.
      return {
        box2TouristRefundAmount: -Math.abs(amountFils),
        box2TouristRefundVat: -Math.abs(vatFils),
      };
    case "import_adjustment":
      return { box7ImportsAdjAmount: amountFils, box7ImportsAdjVat: vatFils };
    case "output_correction":
    case "voluntary_disclosure_output": {
      if (!emirate)
        throw new DomainError(
          "EMIRATE_REQUIRED",
          422,
          undefined,
          "Output corrections need an emirate"
        );
      return { [`${EMIRATE_BOX_PREFIX[emirate]}Adj`]: vatFils } as BoxDelta;
    }
    case "input_correction":
    case "voluntary_disclosure_input":
      return { box9ExpensesAdj: vatFils };
  }
}

async function collectReturnAdjustments(
  companyId: string,
  from: string,
  to: string,
  company: VatCompanyConfig,
  push: (c: VatContribution) => void,
  issues: VatIssue[],
  counts: Record<string, number>,
  tx?: LedgerTx
) {
  if (!(await tableExists("vat_return_adjustments", tx))) return;
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT id, kind, emirate, amount, vat_amount, reason, reference, period_end::text AS period_end
       FROM vat_return_adjustments
      WHERE company_id = $1 AND period_start = $2::date AND period_end = $3::date
      ORDER BY created_at`,
    [companyId, from, to]
  );
  for (const a of rows) {
    const emirate = normaliseEmirate(a.emirate) ?? company.emirate;
    let delta: BoxDelta;
    try {
      delta = returnAdjustmentDelta(a.kind, emirate, fils(a.amount), fils(a.vat_amount));
    } catch {
      issues.push({
        code: "COMPANY_EMIRATE_MISSING",
        message: `Adjustment ${a.reference || a.id} needs an emirate`,
        documentType: "return_adjustment",
        documentId: a.id,
        reference: a.reference,
      });
      continue;
    }
    counts.returnAdjustments += 1;
    push({
      sourceType: "return_adjustment",
      sourceId: a.id,
      reference: a.reference ?? a.kind,
      date: a.period_end,
      counterparty: null,
      counterpartyTrn: null,
      emirate,
      family: "adjustment",
      boxes: delta,
      category: "return_adjustments",
      inLedger: false,
      memo: a.reason,
    });
  }
}

// ─── Entries created from bank lines (A1: H7, M8) ────────────────────────

/**
 * An entry created from a bank statement line with a VAT treatment is an ordinary supply or
 * purchase, not an adjustment (FTA VAT 201 guide: the Adjustment column is for corrections and
 * bad-debt relief). Standard-rated outflow -> Box 9 amount + VAT; standard-rated inflow -> Box 1
 * of the company's emirate; zero-rated inflow -> Box 4; exempt inflow -> Box 5 (which also feeds
 * the partial-exemption ratio). Returns the journal entries reported here so the ledger pass does
 * not report them again as manual VAT journals. Unmatched (reversed) entries drop out.
 */
async function collectBankLineEntries(
  companyId: string,
  from: string,
  to: string,
  company: VatCompanyConfig,
  push: (c: VatContribution) => void,
  issues: VatIssue[],
  counts: Record<string, number>,
  tx?: LedgerTx
): Promise<Set<string>> {
  const reported = new Set<string>();
  if (!(await columnExists("bank_transaction_matches", "vat_treatment", tx))) return reported;
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT m.journal_entry_id, m.vat_treatment, m.vat_net_amount, m.vat_amount,
            to_char(je.date, 'YYYY-MM-DD') AS d, je.entry_number, je.memo, bt.description
       FROM bank_transaction_matches m
       JOIN journal_entries je ON je.id = m.journal_entry_id AND je.company_id = m.company_id
       LEFT JOIN bank_transactions bt ON bt.id = m.bank_transaction_id
      WHERE m.company_id = $1 AND m.vat_treatment IS NOT NULL AND m.status <> 'reversed'
        AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
        AND je.date >= $2::date AND je.date <= $3::date`,
    [companyId, from, to]
  );
  for (const r of rows) {
    reported.add(r.journal_entry_id);
    const net = fils(r.vat_net_amount);
    const vat = fils(r.vat_amount);
    let boxes: BoxDelta;
    let family: VatContribution["family"] = "purchase";
    let emirate: Emirate | null = null;
    if (net > 0) {
      const fam: Vat201Family | null =
        r.vat_treatment === "standard"
          ? "standard"
          : r.vat_treatment === "zero_rated"
            ? "zero_rated"
            : r.vat_treatment === "exempt"
              ? "exempt"
              : null;
      if (!fam) continue;
      if (familyNeedsEmirate(fam) && !company.emirate) {
        issues.push({
          code: "COMPANY_EMIRATE_MISSING",
          message:
            "Set the company's emirate: standard-rated income recorded from a bank line is reported in the Box 1 row of that emirate.",
          documentType: "bank_line_entry",
          documentId: r.journal_entry_id,
          reference: r.entry_number ?? null,
        });
        continue;
      }
      family = fam;
      emirate = familyNeedsEmirate(fam) ? company.emirate : null;
      boxes = salesDelta(fam, company.emirate, net, fam === "standard" ? vat : 0);
    } else {
      if (r.vat_treatment !== "standard" || vat === 0) continue; // zero-rated / exempt purchase
      boxes = purchaseDelta("standard", -net, vat, vat);
    }
    counts.bankLineEntries = (counts.bankLineEntries ?? 0) + 1;
    push({
      sourceType: "bank_line_entry",
      sourceId: r.journal_entry_id,
      reference: r.entry_number ?? null,
      date: r.d,
      counterparty: r.description ?? null,
      counterpartyTrn: null,
      emirate,
      family,
      boxes,
      category: categoryForSource("bank_reconciliation"),
      inLedger: true,
      ledgerSource: "bank_reconciliation",
      memo: r.memo ?? null,
    });
  }
  return reported;
}

// ─── Manual journal lines with a VAT treatment (WQ3: 9.4) ────────────────

/**
 * A manual journal line the user marked with a VAT treatment is a supply or a purchase like a
 * bank-line entry: standard-rated income -> Box 1 of the company's emirate (net + the derived
 * output VAT leg), zero-rated income -> Box 4, exempt income -> Box 5, standard-rated purchase
 * (any non-income account) -> Box 9 (net + the derived input VAT leg). Only an entry whose every
 * VAT-account line is a derived leg (`system_vat`) is reported here; an entry that also carries
 * a hand-made VAT adjustment stays on the manual-journal path below, so nothing is counted
 * twice. Reversed entries drop out (their GL lines then report as journal adjustments, which
 * nets them with the reversal), the same rule as bank-line entries.
 */
async function collectJournalLineVat(
  companyId: string,
  from: string,
  to: string,
  company: VatCompanyConfig,
  vatAccounts: VatAccount[],
  push: (c: VatContribution) => void,
  issues: VatIssue[],
  counts: Record<string, number>,
  tx?: LedgerTx
): Promise<Set<string>> {
  const reported = new Set<string>();
  if (!(await columnExists("journal_lines", "vat_treatment", tx))) return reported;
  const inputIds = vatAccounts.filter((a) => a.vatType === "input").map((a) => a.id);
  const outputIds = vatAccounts.filter((a) => a.vatType === "output").map((a) => a.id);
  const signed = (cond: string, sign: "dr" | "cr") =>
    `COALESCE(SUM(CASE WHEN ${cond} THEN ${
      sign === "dr"
        ? "ROUND(jl.debit * 100) - ROUND(jl.credit * 100)"
        : "ROUND(jl.credit * 100) - ROUND(jl.debit * 100)"
    } ELSE 0 END), 0)::bigint`;
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT jl.entry_id, je.entry_number, je.memo, je.source,
            to_char((je.date + interval '4 hours')::date, 'YYYY-MM-DD') AS d,
            ${signed("jl.vat_treatment = 'standard' AND a.type = 'income'", "cr")} AS std_sales,
            ${signed("jl.vat_treatment = 'zero_rated' AND a.type = 'income'", "cr")} AS zero_sales,
            ${signed("jl.vat_treatment = 'exempt' AND a.type = 'income'", "cr")} AS exempt_sales,
            ${signed("jl.vat_treatment = 'standard' AND a.type <> 'income'", "dr")} AS std_purchases,
            ${signed("jl.system_vat AND jl.account_id = ANY($4::uuid[])", "cr")} AS output_vat,
            ${signed("jl.system_vat AND jl.account_id = ANY($5::uuid[])", "dr")} AS input_vat,
            bool_and(jl.system_vat OR NOT (jl.account_id = ANY($4::uuid[]) OR jl.account_id = ANY($5::uuid[])))
              AS only_derived_vat
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id AND a.company_id = je.company_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
        AND COALESCE(je.entry_kind, 'standard') <> 'reversal'
        AND (je.date + interval '4 hours')::date >= $2::date
        AND (je.date + interval '4 hours')::date <= $3::date
        AND EXISTS (SELECT 1 FROM journal_lines x WHERE x.entry_id = je.id AND x.vat_treatment IS NOT NULL)
      GROUP BY jl.entry_id, je.entry_number, je.memo, je.source, je.date`,
    [companyId, from, to, outputIds, inputIds]
  );
  for (const r of rows) {
    if (r.only_derived_vat !== true) continue;
    const stdSales = Number(r.std_sales);
    const zeroSales = Number(r.zero_sales);
    const exemptSales = Number(r.exempt_sales);
    const stdPurchases = Number(r.std_purchases);
    const outputVat = Number(r.output_vat);
    const inputVat = Number(r.input_vat);
    if ((stdSales !== 0 || outputVat !== 0) && !company.emirate) {
      issues.push({
        code: "COMPANY_EMIRATE_MISSING",
        message:
          "Set the company's emirate: standard-rated income recorded in a journal is reported in the Box 1 row of that emirate.",
        documentType: "journal",
        documentId: r.entry_id,
        reference: r.entry_number ?? null,
      });
      continue;
    }
    reported.add(r.entry_id);
    const base = {
      sourceType: "journal" as const,
      sourceId: r.entry_id as string,
      reference: (r.entry_number as string) ?? null,
      date: r.d as string,
      counterparty: null,
      counterpartyTrn: null,
      category: categoryForSource(r.source),
      inLedger: true,
      ledgerSource: r.source as string,
      memo: (r.memo as string) ?? null,
    };
    if (stdSales !== 0 || outputVat !== 0) {
      push({
        ...base,
        emirate: company.emirate,
        family: "standard",
        boxes: salesDelta("standard", company.emirate, stdSales, outputVat),
      });
    }
    if (zeroSales !== 0) {
      push({
        ...base,
        emirate: null,
        family: "zero_rated",
        boxes: salesDelta("zero_rated", null, zeroSales, 0),
      });
    }
    if (exemptSales !== 0) {
      push({
        ...base,
        emirate: null,
        family: "exempt",
        boxes: salesDelta("exempt", null, exemptSales, 0),
      });
    }
    if (stdPurchases !== 0 || inputVat !== 0) {
      push({
        ...base,
        emirate: null,
        family: "purchase",
        boxes: purchaseDelta("standard", stdPurchases, inputVat, inputVat),
      });
    }
    counts.journalVatLines = (counts.journalVatLines ?? 0) + 1;
  }
  return reported;
}

// ─── Ledger ──────────────────────────────────────────────────────────────

export interface VatAccount {
  id: string;
  code: string;
  vatType: "input" | "output";
}

export async function loadVatAccounts(companyId: string, tx?: LedgerTx): Promise<VatAccount[]> {
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT id, code, vat_type FROM accounts
      WHERE company_id = $1
        AND ((is_vat_account = true AND vat_type IN ('input','output')) OR code IN ('1050','2020'))`,
    [companyId]
  );
  return rows.map((r) => ({
    id: r.id,
    code: r.code,
    vatType: (r.vat_type === "input" || r.vat_type === "output"
      ? r.vat_type
      : r.code === "1050"
        ? "input"
        : "output") as "input" | "output",
  }));
}

interface ManualJournal {
  entryId: string;
  entryNumber: string;
  date: string;
  source: string;
  memo: string | null;
  outputFils: number;
  inputFils: number;
}

async function collectLedger(
  companyId: string,
  from: string,
  to: string,
  vatAccounts: VatAccount[],
  /** Entries already reported from their document (bank-line entries with a VAT treatment). */
  documentEntries: ReadonlySet<string> = new Set(),
  tx?: LedgerTx
): Promise<LedgerVat> {
  const byCategory = new Map<ReconCategory, { output: number; input: number }>();
  const byCategoryDate: LedgerVat["byCategoryDate"] = [];
  const dated = new Map<string, LedgerVat["byCategoryDate"][number]>();
  const manual = new Map<string, ManualJournal>();
  if (vatAccounts.length === 0) return { byCategory, byCategoryDate, manual: [] };
  const typeOf = new Map(vatAccounts.map((a) => [a.id, a.vatType]));
  const lines = await ledgerLines(
    companyId,
    {
      from,
      to,
      accountIds: vatAccounts.map((a) => a.id),
      vatPeriod: true,
    },
    ledgerQueryable(tx)
  );
  // Reversal entries carry the original entry id: resolve them to the original's source.
  const reversalIds = [
    ...new Set(lines.filter((l) => l.source === "reversal" && l.sourceId).map((l) => l.sourceId!)),
  ];
  const originalSource = new Map<string, string>();
  if (reversalIds.length) {
    const { rows } = await ledgerQueryable(tx).query(
      `SELECT id, source FROM journal_entries WHERE company_id = $1 AND id = ANY($2::uuid[])`,
      [companyId, reversalIds]
    );
    for (const r of rows) originalSource.set(r.id, r.source);
  }
  // Entries linked from receipts are receipt postings whatever their source tag says.
  const entryIds = [...new Set(lines.map((l) => l.entryId))];
  const receiptEntries = new Set<string>();
  if (entryIds.length) {
    const { rows } = await ledgerQueryable(tx).query(
      `SELECT journal_entry_id FROM receipts WHERE company_id = $1 AND journal_entry_id = ANY($2::uuid[])`,
      [companyId, entryIds]
    );
    for (const r of rows) receiptEntries.add(r.journal_entry_id);
  }
  for (const l of lines) {
    let source = l.source || "manual";
    if (source === "reversal" && l.sourceId) source = originalSource.get(l.sourceId) ?? source;
    if (receiptEntries.has(l.entryId)) source = "receipt";
    // Paying / receiving a filed return's VAT settles a prior period: not this period's tax.
    if (source === VAT_SETTLEMENT_SOURCE) continue;
    const t = typeOf.get(l.accountId);
    const out = t === "output" ? l.credit - l.debit : 0;
    const inp = t === "input" ? l.debit - l.credit : 0;
    const cat = categoryForSource(source);
    const agg = byCategory.get(cat) ?? { output: 0, input: 0 };
    agg.output += out;
    agg.input += inp;
    byCategory.set(cat, agg);
    const dkey = `${cat}|${l.entryId}`;
    const d = dated.get(dkey) ?? { category: cat, date: l.date, output: 0, input: 0 };
    d.output += out;
    d.input += inp;
    dated.set(dkey, d);
    if (!DOC_SOURCES.has(source) && !documentEntries.has(l.entryId)) {
      const m = manual.get(l.entryId) ?? {
        entryId: l.entryId,
        entryNumber: l.entryNumber,
        date: l.date,
        source,
        memo: l.memo,
        outputFils: 0,
        inputFils: 0,
      };
      m.outputFils += out;
      m.inputFils += inp;
      manual.set(l.entryId, m);
    }
  }
  for (const d of dated.values()) if (d.output !== 0 || d.input !== 0) byCategoryDate.push(d);
  return {
    byCategory,
    byCategoryDate,
    manual: [...manual.values()].filter((m) => m.outputFils !== 0 || m.inputFils !== 0),
  };
}

interface LedgerVat {
  byCategory: Map<ReconCategory, { output: number; input: number }>;
  /** Same balances split per journal entry (with its date), so a non-AED member converts each
   * entry at its date exactly as its document contribution is converted (S8). */
  byCategoryDate: Array<{ category: ReconCategory; date: string; output: number; input: number }>;
  manual: ManualJournal[];
}

// ─── VAT groups ──────────────────────────────────────────────────────────

/** The TRNs whose documents a VAT group eliminates: the group TRN and every member's own TRN. */
export function groupEliminationTrns(
  group: Pick<VatGroupInfo, "groupTrn">,
  memberRows: Array<{ trn_vat_number: string | null }>
): Set<string> {
  const trns = new Set<string>([group.groupTrn]);
  for (const r of memberRows) if (r.trn_vat_number) trns.add(String(r.trn_vat_number).trim());
  return trns;
}

/** The engine's elimination rule for a document counterparty TRN (receipts, bills, notes). */
export function isEliminatedTrn(trn: unknown, eliminateTrns: ReadonlySet<string>): boolean {
  return !!trn && eliminateTrns.has(String(trn).trim());
}

/**
 * The VAT 201 scope of a company for read-only audits, as the engine decides it: the TRNs eliminated
 * when the company is in a configured VAT group (as representative, or as a member of a group whose
 * representative has member authority), and, for a company outside a group, the registration date
 * before which documents are not reported (T-555). Today's group, not a filed return's frozen one.
 */
export async function loadVatAuditScope(
  companyId: string,
  tx?: LedgerTx
): Promise<{ eliminateTrns: Set<string>; registrationDate: string | null }> {
  const q = ledgerQueryable(tx);
  let group = await loadVatGroupForRepresentative(companyId, tx);
  if (!group) {
    const {
      rows: [t],
    } = await q.query("SELECT to_regclass('public.vat_group_members') AS t");
    if (t?.t) {
      const {
        rows: [m],
      } = await q.query(
        `SELECT g.representative_company_id AS rep
           FROM vat_group_members m JOIN vat_groups g ON g.id = m.group_id
          WHERE m.company_id = $1 LIMIT 1`,
        [companyId]
      );
      if (m?.rep) group = await loadVatGroupForRepresentative(String(m.rep), tx);
    }
  }
  if (group?.memberAuthority) {
    const { rows } = await q.query(
      `SELECT id, trn_vat_number FROM companies WHERE id = ANY($1::uuid[])`,
      [group.memberIds]
    );
    return {
      eliminateTrns: groupEliminationTrns(group, rows as Array<{ trn_vat_number: string | null }>),
      registrationDate: null,
    };
  }
  const company = await loadVatCompany(companyId, tx);
  return { eliminateTrns: new Set(), registrationDate: company.registrationDate };
}

/** The group path ignores member registration dates: group membership governs the scope (T-555). */
async function computeGroup(
  input: ComputeVatInput,
  company: VatCompanyConfig,
  group: VatGroupInfo,
  tx?: LedgerTx
): Promise<VatComputation> {
  const { rows } = await ledgerQueryable(tx).query(
    `SELECT id, trn_vat_number FROM companies WHERE id = ANY($1::uuid[])`,
    [group.memberIds]
  );
  const trns = groupEliminationTrns(group, rows as Array<{ trn_vat_number: string | null }>);
  const parts: VatComputation[] = [];
  for (const memberId of group.memberIds) {
    const memberCompany = memberId === company.id ? company : await loadVatCompany(memberId, tx);
    parts.push(await computeSingle({ ...input, companyId: memberId }, memberCompany, trns, tx));
  }
  const boxes = emptyBoxes();
  const contributions: VatContribution[] = [];
  const issues: VatIssue[] = [];
  const excluded: VatComputation["excluded"] = {
    outOfScopeFils: 0,
    outOfScope: [],
    intraGroup: [],
  };
  const counts: Record<string, number> = {};
  for (const p of parts) {
    for (const c of p.contributions) {
      contributions.push(c);
      addDelta(boxes, c.boxes);
    }
    issues.push(...p.issues);
    excluded.outOfScopeFils += p.excluded.outOfScopeFils;
    excluded.outOfScope.push(...p.excluded.outOfScope);
    excluded.intraGroup.push(...p.excluded.intraGroup);
    for (const [k, v] of Object.entries(p.counts)) counts[k] = (counts[k] ?? 0) + v;
  }
  // S8: member boxes are filed in AED, so a non-AED member's VAT GL balances are converted to
  // AED the same way (fx.toVatFilingCurrency at the entry date) before the group reconciliation.
  const ledgers: Array<Map<ReconCategory, { output: number; input: number }>> = [];
  for (const p of parts) ledgers.push(await groupMemberLedgerInAed(p, issues, tx));
  // T-1069: partial exemption is computed per member (same gate as computeSingle), not for the
  // group as one taxable person, so a group with a partially exempt member cannot be filed here.
  // A preview (allowIncomplete) still shows the figures.
  if (parts.some((p) => p.company.partialExemptionEnabled || p.company.exemptSupplyRatio > 0)) {
    issues.push({
      code: "VAT_GROUP_PARTIAL_EXEMPTION_UNSUPPORTED",
      severity: "error",
      message:
        "A member of this VAT group is partially exempt. Partial exemption is computed per member, not for the group, so this group return cannot be filed here.",
    });
  }
  if (!input.allowIncomplete && blockingIssues(issues).length > 0)
    throwBlocking(blockingIssues(issues));
  const boxesFils = deriveTotals(boxes);
  const recon = parts.map((p) => p.reconciliation);
  // T-634: a member's AED document (aedBoxes) is filed at its own AED figures, while the member's
  // ledger is converted at the official rate. The reconciliation therefore compares like with like
  // (the same documents converted at the official rate, reconBoxes); the filed boxes differ from
  // that by exactly the document-vs-official rate difference on AED documents.
  const reconBoxesTotal = emptyBoxes();
  const reconContributions = contributions.map((c) =>
    c.reconBoxes ? { ...c, boxes: c.reconBoxes } : c
  );
  for (const c of reconContributions) addDelta(reconBoxesTotal, c.boxes);
  const reconciliation = buildReconciliation({
    boxes: deriveTotals(reconBoxesTotal),
    contributions: reconContributions,
    ledgerByCategory: mergeLedgerMaps(ledgers),
    hasVatAccounts: recon.some((r) => r.hasVatAccounts),
  });
  const result: VatComputation = {
    ...parts.find((p) => p.companyId === company.id)!,
    company: { ...company, trn: group.groupTrn },
    boxesFils,
    boxes: boxesToAed(boxesFils),
    contributions,
    excluded,
    issues,
    complete: blockingIssues(issues).length === 0,
    counts,
    reconciliation,
    partialExemption: {
      exemptSupplyRatio: company.exemptSupplyRatio,
      recoverableRatio: 1 - company.exemptSupplyRatio,
      grossInputVatFils: parts.reduce((s, p) => s + p.partialExemption.grossInputVatFils, 0),
      apportionedFils: parts.reduce((s, p) => s + p.partialExemption.apportionedFils, 0),
    },
    group,
  };
  memberComputations.set(result, parts);
  return result;
}

/** A member's VAT GL balances by category, in its functional currency (AED members) or AED. */
async function groupMemberLedgerInAed(
  part: VatComputation,
  issues: VatIssue[],
  tx?: LedgerTx
): Promise<Map<ReconCategory, { output: number; input: number }>> {
  const m = new Map<ReconCategory, { output: number; input: number }>();
  if (part.company.baseCurrency === VAT_FILING_CURRENCY) {
    for (const row of part.reconciliation.byCategory) {
      m.set(row.category, { output: row.ledgerOutputFils, input: row.ledgerInputFils });
    }
    return m;
  }
  const toAed = await resolveToAed(part.companyId, tx);
  const missing = new Set<string>();
  for (const row of ledgerByDate.get(part) ?? []) {
    if (missing.has(row.date)) continue;
    try {
      const output = row.output ? (await toAed(row.output, row.date)).fils : 0;
      const input = row.input ? (await toAed(row.input, row.date)).fils : 0;
      const agg = m.get(row.category) ?? { output: 0, input: 0 };
      agg.output += output;
      agg.input += input;
      m.set(row.category, agg);
    } catch (err) {
      if (err instanceof DomainError && err.code === "NO_EXCHANGE_RATE") {
        missing.add(row.date);
        if (!issues.some((i) => i.code === "NO_EXCHANGE_RATE" && i.documentId === part.companyId)) {
          issues.push({
            code: "NO_EXCHANGE_RATE",
            message: `No ${part.company.baseCurrency}→AED rate on or before ${row.date} for VAT group member ${part.company.name}: its VAT ledger cannot be reconciled in AED`,
            documentType: "vat_group_member",
            documentId: part.companyId,
            reference: part.company.name,
          });
        }
        continue;
      }
      throw err;
    }
  }
  return m;
}

function mergeLedgerMaps(
  maps: Array<Map<ReconCategory, { output: number; input: number }>>
): Map<ReconCategory, { output: number; input: number }> {
  const m = new Map<ReconCategory, { output: number; input: number }>();
  for (const map of maps) {
    for (const [category, row] of map) {
      const agg = m.get(category) ?? { output: 0, input: 0 };
      agg.output += row.output;
      agg.input += row.input;
      m.set(category, agg);
    }
  }
  return m;
}

// ─── Convenience views ───────────────────────────────────────────────────

export function outputVatFils(c: VatComputation): number {
  return c.boxesFils.box12TotalDueTax;
}
export function inputVatFils(c: VatComputation): number {
  return c.boxesFils.box13RecoverableTax;
}

export { outputEffect, inputEffect };
