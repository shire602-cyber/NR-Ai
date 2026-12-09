import { and, desc, eq, inArray } from "drizzle-orm";

import type { Request } from "express";
import { db } from "../db";
import { ConflictError, DomainError, NotFoundError, ValidationError } from "../errors";
import { assertPeriodNotLocked } from "./period-lock.service";
import { isPostableVatCategory } from "./vat-workpaper-posting";
import { createBill } from "./bill-payment.service";
import { createDraftInvoice } from "./connectors/draft-documents";
import { issueInvoiceInTx } from "./invoice-posting.service";
import { recordAudit } from "./audit.service";
import { assertDifferentActor } from "../middleware/companyRolePolicy";
import { lockVatGroupMembership, lockVatReturns } from "../ledger/vat-lock";
import {
  assertReturnIsEditable,
  findReturnForPeriod,
  lockVatReturnScope,
  reconciliationSnapshot,
  validateReturnPeriod,
  vatReturnColumns,
} from "../tax/vat-returns.service";
import {
  assertVerifiedVatGroup,
  authorizeVatFilingGroup,
  loadVatGroupForRepresentative,
} from "../ledger/vat-group-scope";
import {
  defineMachine,
  reverseBySource,
  transitionRow,
  withLedgerTx,
  type LedgerTx,
} from "../ledger";
import { ledgerQueryable } from "../ledger/tx";
import { filsToNumber, mulRate, sumFils, toFils } from "../../shared/money";
import { validateUaeTrn } from "../../shared/receipt-ocr-parser";
import { classifySupply } from "../../shared/vat-classification";
import { computeVat201 } from "../tax/vat-engine";
import { normaliseEmirate as normaliseEmirateStrict } from "../tax/vat-boxes";
import {
  companies,
  journalEntries,
  vatReturns,
  vatWorkpaperAttachments,
  vatWorkpaperRows,
  vatWorkpapers,
  type VatWorkpaper,
  type VatWorkpaperRow,
} from "../../shared/schema";

export const VAT_WORKPAPER_CATEGORIES = [
  "standard_sale",
  "tourist_refund",
  "reverse_charge_output",
  "zero_rated_sale",
  "exempt_sale",
  "import",
  "import_adjustment",
  "standard_expense",
  "reverse_charge_input",
  "import_recovery",
  "manual_adjustment",
] as const;

export type VatWorkpaperCategory = (typeof VAT_WORKPAPER_CATEGORIES)[number];
export type VatWorkpaperRowStatus = "draft" | "approved" | "excluded";
export type VatWorkpaperSourceMethod = "manual" | "ocr" | "import" | "generated";

type Vat201Totals = Record<string, number>;

export interface VatWorkpaperRowInput {
  rowCategory: VatWorkpaperCategory;
  vat201Box?: string | null;
  invoiceNumber?: string | null;
  documentDate?: Date | string | null;
  counterpartyName?: string | null;
  counterpartyTrn?: string | null;
  emirate?: string | null;
  taxableAmount?: number | string | null;
  vatAmount?: number | string | null;
  adjustmentAmount?: number | string | null;
  grossAmount?: number | string | null;
  status?: VatWorkpaperRowStatus;
  sourceMethod?: VatWorkpaperSourceMethod;
  sourceDocumentType?: string | null;
  sourceDocumentId?: string | null;
  notes?: string | null;
  auditReason?: string | null;
  /** Required when VAT is not 5% / 0% of the taxable amount (R15-01). */
  vatOverrideReason?: string | null;
}

export interface VatWorkpaperAttachmentInput {
  fileName: string;
  mimeType: string;
  filePath?: string | null;
  extractedText?: string | null;
  extractionJson?: Record<string, unknown>;
}

const EMIRATE_BOX_PREFIX: Record<string, string> = {
  abu_dhabi: "box1aAbuDhabi",
  dubai: "box1bDubai",
  sharjah: "box1cSharjah",
  ajman: "box1dAjman",
  umm_al_quwain: "box1eUmmAlQuwain",
  ras_al_khaimah: "box1fRasAlKhaimah",
  fujairah: "box1gFujairah",
};

const OUTPUT_AMOUNT_BOXES = [
  "box1aAbuDhabiAmount",
  "box1bDubaiAmount",
  "box1cSharjahAmount",
  "box1dAjmanAmount",
  "box1eUmmAlQuwainAmount",
  "box1fRasAlKhaimahAmount",
  "box1gFujairahAmount",
  "box2TouristRefundAmount",
  "box3ReverseChargeAmount",
  "box4ZeroRatedAmount",
  "box5ExemptAmount",
  "box6ImportsAmount",
  "box7ImportsAdjAmount",
] as const;

const OUTPUT_VAT_BOXES = [
  "box1aAbuDhabiVat",
  "box1bDubaiVat",
  "box1cSharjahVat",
  "box1dAjmanVat",
  "box1eUmmAlQuwainVat",
  "box1fRasAlKhaimahVat",
  "box1gFujairahVat",
  "box2TouristRefundVat",
  "box3ReverseChargeVat",
  "box6ImportsVat",
  "box7ImportsAdjVat",
] as const;

const OUTPUT_ADJ_BOXES = [
  "box1aAbuDhabiAdj",
  "box1bDubaiAdj",
  "box1cSharjahAdj",
  "box1dAjmanAdj",
  "box1eUmmAlQuwainAdj",
  "box1fRasAlKhaimahAdj",
  "box1gFujairahAdj",
] as const;

const INPUT_AMOUNT_BOXES = ["box9ExpensesAmount", "box10ReverseChargeAmount"] as const;
const INPUT_VAT_BOXES = ["box9ExpensesVat", "box10ReverseChargeVat"] as const;
const INPUT_ADJ_BOXES = ["box9ExpensesAdj"] as const;

const ALL_TOTAL_KEYS = [
  ...OUTPUT_AMOUNT_BOXES,
  ...OUTPUT_VAT_BOXES,
  ...OUTPUT_ADJ_BOXES,
  ...INPUT_AMOUNT_BOXES,
  ...INPUT_VAT_BOXES,
  ...INPUT_ADJ_BOXES,
  "box8TotalAmount",
  "box8TotalVat",
  "box8TotalAdj",
  "box11TotalAmount",
  "box11TotalVat",
  "box11TotalAdj",
  "box12TotalDueTax",
  "box13RecoverableTax",
  "box14PayableTax",
] as const;

const DERIVED_TOTAL_KEYS = new Set([
  "box8TotalAmount",
  "box8TotalVat",
  "box8TotalAdj",
  "box11TotalAmount",
  "box11TotalVat",
  "box11TotalAdj",
  "box12TotalDueTax",
  "box13RecoverableTax",
  "box14PayableTax",
]);

export function emptyVat201Totals(): Vat201Totals {
  return Object.fromEntries(ALL_TOTAL_KEYS.map((key) => [key, 0]));
}

function toMoney(value: unknown): number {
  const parsed = Number(value ?? 0);
  if (!Number.isFinite(parsed)) return 0;
  return Math.round(parsed * 100) / 100;
}

function parseDate(value: Date | string | null | undefined): Date | null {
  if (!value) return null;
  if (typeof value === "string") {
    const trimmed = value.trim();
    const dmy = trimmed.match(/^(\d{1,2})[/.-](\d{1,2})[/.-](\d{4})$/);
    if (dmy) {
      const [, day, month, year] = dmy;
      return new Date(Date.UTC(Number(year), Number(month) - 1, Number(day)));
    }
  }
  const date = value instanceof Date ? value : new Date(value);
  if (Number.isNaN(date.getTime())) return null;
  return date;
}

/** Workpaper amount to integer fils; a non-finite value counts as 0 (same as toMoney). */
function toWorkpaperFils(value: unknown): number {
  const parsed = Number(value ?? 0);
  if (!Number.isFinite(parsed)) return 0;
  return toFils(parsed, { rounding: "halfUp" });
}

function addFils(fils: Record<string, number>, key: string, value: number): void {
  fils[key] = (fils[key] ?? 0) + value;
}

function requireAuditReasonForOverride(input: VatWorkpaperRowInput): void {
  if (input.rowCategory === "manual_adjustment" && !input.auditReason?.trim()) {
    throw new ValidationError("Manual VAT adjustments require an audit reason");
  }
}

/**
 * R07-09 / R15-06: never guess the emirate. Missing or unknown is null; a standard-rated row
 * with no emirate is rejected (422) instead of being filed under Dubai.
 */
function normalizeEmirate(emirate: string | null | undefined): string | null {
  return normaliseEmirateStrict(emirate ?? null);
}

function requireEmirate(emirate: string | null | undefined): string {
  if (!emirate || !String(emirate).trim()) {
    throw new DomainError(
      "EMIRATE_REQUIRED",
      422,
      { field: "emirate" },
      "Standard-rated rows need the emirate of supply (Box 1a-1g); it is never assumed."
    );
  }
  const e = normalizeEmirate(emirate);
  if (!e) {
    throw new DomainError("INVALID_EMIRATE", 422, { emirate }, `Unknown emirate "${emirate}"`);
  }
  return e;
}

export function mapVatWorkpaperRowToBox(input: {
  rowCategory: VatWorkpaperCategory | string;
  emirate?: string | null;
  vat201Box?: string | null;
}): string {
  if (input.rowCategory === "manual_adjustment") {
    if (!input.vat201Box) throw new ValidationError("Manual adjustment rows require a VAT 201 box");
    if (
      !(ALL_TOTAL_KEYS as readonly string[]).includes(input.vat201Box) ||
      DERIVED_TOTAL_KEYS.has(input.vat201Box)
    ) {
      throw new ValidationError("Manual adjustment VAT 201 box is not supported");
    }
    return input.vat201Box;
  }

  switch (input.rowCategory) {
    case "standard_sale":
      return `${EMIRATE_BOX_PREFIX[requireEmirate(input.emirate)]}Amount`;
    case "tourist_refund":
      return "box2TouristRefundAmount";
    case "reverse_charge_output":
      return "box3ReverseChargeAmount";
    case "zero_rated_sale":
      return "box4ZeroRatedAmount";
    case "exempt_sale":
      return "box5ExemptAmount";
    case "import":
      return "box6ImportsAmount";
    case "import_adjustment":
      return "box7ImportsAdjAmount";
    case "standard_expense":
      return "box9ExpensesAmount";
    case "reverse_charge_input":
    case "import_recovery":
      return "box10ReverseChargeAmount";
    default:
      throw new ValidationError("Unsupported VAT workpaper row category");
  }
}

/** T-695: display reason on the Box 10 row that carries the recoverable share of a pulled import. */
export const IMPORT_RECOVERY_REASON = "Recoverable share of import VAT";

/**
 * T-2010: the only manual rows that may differ from the 5% / 0% rate by an override reason, bound
 * to their category. An import's VAT is the customs-declared amount (not 5% of net), and a domestic
 * reverse-charge supply is standard_sale with VAT 0. Everything else has no reason bypass; input-side
 * rows may under-recover (see validateVatWorkpaperRow). Engine rows skip the check by sourceMethod.
 */
export const BOUND_VAT_OVERRIDE_REASONS: Readonly<Record<string, readonly string[]>> = {
  import: ["Customs import VAT"],
  standard_sale: ["Domestic reverse-charge supply: no VAT charged"],
};
const INPUT_SIDE_CATEGORIES = new Set(["standard_expense", "reverse_charge_input"]);

/** A Box 10 row that carries the recoverable share of an import: the category, or the legacy reason. */
export function isImportRecoveryRow(row: {
  rowCategory: string;
  sourceMethod?: string | null;
  vatOverrideReason?: string | null;
}): boolean {
  if (row.sourceMethod === "generated") return false;
  if (row.rowCategory === "import_recovery") return true;
  return (
    row.rowCategory === "reverse_charge_input" &&
    row.vatOverrideReason?.trim() === IMPORT_RECOVERY_REASON
  );
}

type WorkpaperTotalsRow = Pick<
  VatWorkpaperRow,
  | "rowCategory"
  | "vat201Box"
  | "emirate"
  | "taxableAmount"
  | "vatAmount"
  | "adjustmentAmount"
  | "status"
> & {
  sourceMethod?: string | null;
  sourceDocumentId?: string | null;
  vatOverrideReason?: string | null;
};

export function calculateVatWorkpaperTotals(rows: WorkpaperTotalsRow[]): Vat201Totals {
  return analyseVatWorkpaper(rows).totals;
}

/**
 * The totals plus the facts the Box 13 import mirror is decided from. `mirrorParts` is every
 * approved Box 6 / Box 7 VAT contribution the mirror would cover (one per unpaired import, per
 * import_adjustment row and per manual_adjustment on Box 6/7), so the mirror warning counts the
 * same set instead of re-classifying rows.
 */
function analyseVatWorkpaper(rows: WorkpaperTotalsRow[]): {
  totals: Vat201Totals;
  mirrorParts: Array<{ fils: number; box: "box6ImportsVat" | "box7ImportsAdjVat" }>;
  hasExplicitBox10: boolean;
} {
  // All arithmetic is in integer fils; AED numbers are produced only at the output (T-086).
  const fils: Record<string, number> = Object.fromEntries(ALL_TOTAL_KEYS.map((key) => [key, 0]));

  // T-695: a pulled import carries its recoverable share as a generated Box 10 row for the SAME
  // source document. Pairing is per document, so legacy / manual imports in the same workpaper
  // keep the mirror.
  const generatedKey = (row: { sourceMethod?: string | null; sourceDocumentId?: string | null }) =>
    row.sourceMethod === "generated" && row.sourceDocumentId ? row.sourceDocumentId : null;
  // Pair on the recovery row existing, whatever its status: a draft, excluded or nil row means
  // "recovery is the row's amount (zero while it is not approved)", never the full mirror.
  const recoveryDocs = new Set<string>();
  for (const row of rows) {
    const key = generatedKey(row);
    if (!key) continue;
    if (row.rowCategory === "reverse_charge_input" || row.rowCategory === "import_recovery")
      recoveryDocs.add(key);
  }
  // T-2012: a generated recovery partner only counts while its paired generated import (same
  // source document) is approved; excluding the import drops the partner from Box 10/13 too.
  // Generated Box 10 rows with no generated import row (reverse-charge service bills) always count.
  const generatedImportDocs = new Set<string>();
  const approvedGeneratedImportDocs = new Set<string>();
  for (const row of rows) {
    const key = generatedKey(row);
    if (!key || row.rowCategory !== "import") continue;
    generatedImportDocs.add(key);
    if (row.status === "approved") approvedGeneratedImportDocs.add(key);
  }
  // Per-row Box 6 / Box 7 VAT contributions that the Box 13 mirror may cover.
  const mirrorParts: Array<{ fils: number; box: "box6ImportsVat" | "box7ImportsAdjVat" }> = [];
  let explicitBox10Rows = 0;
  let manualBox10Fils = 0;
  let manualBox3Fils = 0;
  for (const row of rows) {
    if (row.status !== "approved") continue;
    const category = row.rowCategory as VatWorkpaperCategory;
    const key = generatedKey(row);
    if (
      key &&
      (category === "reverse_charge_input" || category === "import_recovery") &&
      generatedImportDocs.has(key) &&
      !approvedGeneratedImportDocs.has(key)
    )
      continue;
    // T-2022: a generated import_adjustment of a paired document is paired too. The cap
    // (assertImportRecoveryWithinImportVat) already drops it from headroom because the generated
    // recovery row covers that document's whole import VAT; the mirror must agree.
    const pairedImport =
      (category === "import" || category === "import_adjustment") &&
      key !== null &&
      recoveryDocs.has(key);
    if (isImportRecoveryRow(row)) {
      explicitBox10Rows += 1;
    }
    // T-749: the fallback offset uses only rows the preparer entered; generated reverse-charge
    // rows (a pulled RC bill, partly recovered) must not absorb the preparer's Box 10 row.
    if (row.sourceMethod !== "generated") {
      if (category === "reverse_charge_input" || category === "import_recovery")
        manualBox10Fils += toWorkpaperFils(row.vatAmount);
      if (category === "reverse_charge_output") manualBox3Fils += toWorkpaperFils(row.vatAmount);
    }
    const taxableFils = toWorkpaperFils(row.taxableAmount);
    const vatFils = toWorkpaperFils(row.vatAmount);
    const adjustmentFils = toWorkpaperFils(row.adjustmentAmount);

    if (category === "manual_adjustment") {
      const adjusted = adjustmentFils || vatFils || taxableFils;
      addFils(fils, row.vat201Box as string, adjusted);
      if (row.vat201Box === "box6ImportsVat" || row.vat201Box === "box7ImportsAdjVat")
        mirrorParts.push({ fils: adjusted, box: row.vat201Box });
      continue;
    }

    let amountBox: string;
    try {
      amountBox = mapVatWorkpaperRowToBox({
        rowCategory: category,
        emirate: row.emirate,
        vat201Box: row.vat201Box,
      });
    } catch {
      // Legacy rows that cannot be mapped (e.g. no emirate) stay out of the totals; generating
      // a return from the workpaper lists them (422) instead of guessing.
      continue;
    }
    // Box 2 (tourist refunds) sits on the output side and reduces output tax.
    const sign = category === "tourist_refund" ? -1 : 1;
    addFils(fils, amountBox, sign === -1 ? -Math.abs(taxableFils) : taxableFils);

    if (amountBox.endsWith("Amount")) {
      const vatBox = amountBox.replace(/Amount$/, "Vat");
      if ((ALL_TOTAL_KEYS as readonly string[]).includes(vatBox))
        addFils(fils, vatBox, sign === -1 ? -Math.abs(vatFils) : vatFils);
      if (!pairedImport && (vatBox === "box6ImportsVat" || vatBox === "box7ImportsAdjVat"))
        mirrorParts.push({ fils: vatFils, box: vatBox });
    }

    if (category === "standard_sale") {
      const adjBox = amountBox.replace(/Amount$/, "Adj");
      addFils(fils, adjBox, adjustmentFils);
    } else if (category === "standard_expense") {
      addFils(fils, "box9ExpensesAdj", adjustmentFils);
    }
  }

  const sumKeys = (keys: readonly string[]) => sumFils(keys.map((key) => fils[key] ?? 0));
  fils.box8TotalAmount = sumKeys(OUTPUT_AMOUNT_BOXES);
  fils.box8TotalVat = sumKeys(OUTPUT_VAT_BOXES);
  fils.box8TotalAdj = sumKeys(OUTPUT_ADJ_BOXES);
  fils.box11TotalAmount = sumKeys(INPUT_AMOUNT_BOXES);
  fils.box11TotalVat = sumKeys(INPUT_VAT_BOXES);
  fils.box11TotalAdj = sumKeys(INPUT_ADJ_BOXES);
  // Same rule as vat-boxes deriveTotals: Box 12 = Box 8 VAT + Box 8 adjustments.
  fils.box12TotalDueTax = fils.box8TotalVat + fils.box8TotalAdj;
  // A-B6: import VAT (boxes 6 and 7) is declared as output/due tax above, but
  // under the import-VAT mechanism a fully-taxable person also recovers it as
  // input tax — otherwise net VAT payable is overstated by the full import VAT.
  // Mirror the import VAT into recoverable so it nets to nil for fully-taxable
  // importers. (There is no manual import-recovery row category, so this cannot
  // double-count an existing entry.)
  // T-695: the engine puts only the recoverable share of an import in Box 10. Pulled import rows
  // now carry that share as a marked Box 10 row paired by source document), so those imports are not mirrored.
  // For imports without a paired generated Box 10 row (legacy / manual import rows) the mirror covers only the part of the
  // import VAT not already matched by a Box 10 row beyond the Box 3 reverse-charge output, so a
  // preparer who also enters a Box 10 row is not counted twice.
  const importVatFils = sumFils(mirrorParts.map((part) => part.fils));
  // T-749: a non-generated reverse_charge_input row tagged vatOverrideReason =
  // IMPORT_RECOVERY_REASON IS the import recovery, so the import is not mirrored on top (the row
  // is already in Box 11 above). Untagged manual Box 10 rows (e.g. a services reverse charge)
  // leave the mirror alone. The Box 3 offset heuristic is the fallback when no tagged row
  // exists: it let a partially recovered reverse charge (generated Box 3 and
  // Box 10 rows) absorb the preparer's Box 10 and overstate Box 13.
  const hasExplicitBox10 = explicitBox10Rows > 0;
  // T-2012 (chief decision): with ANY approved explicit recovery row the mirror stays off, exactly
  // as T-2010: the row may be nil, or one pro-rata row for several imports, so it is never
  // apportioned. importVatWorkpaperWarnings tells the preparer when that matters.
  const importVatRecoverableFils = hasExplicitBox10
    ? 0
    : Math.max(
        0,
        Math.min(importVatFils, importVatFils - Math.max(0, manualBox10Fils - manualBox3Fils))
      );
  fils.box13RecoverableTax = fils.box11TotalVat + fils.box11TotalAdj + importVatRecoverableFils;
  // T-086: this is the workpaper's own reconciliation sum (approved workpaper rows only),
  // NOT the VAT 201 return figure. The return's Box 14 comes from computeVat201; the workpaper
  // detail serves both so a reviewer can see any difference (see withEngineBox14).
  const workpaperNetTaxFils = fils.box12TotalDueTax - fils.box13RecoverableTax;
  fils.box14PayableTax = workpaperNetTaxFils;

  return {
    totals: Object.fromEntries(ALL_TOTAL_KEYS.map((key) => [key, filsToNumber(fils[key] ?? 0)])),
    mirrorParts,
    hasExplicitBox10,
  };
}

/**
 * A-B9: Reverse charge is self-accounting — the output VAT declared in Box 3
 * should normally be matched by a recoverable input entry in Box 10 (a
 * fully-taxable person nets to nil). The workpaper keeps these as two manual
 * rows, so entering only one silently over- or under-declares VAT. Rather than
 * auto-mirroring (which would double-count when both legs ARE entered), surface
 * the imbalance as a warning the preparer can resolve. Returns null when the
 * legs match (within a fil) or there is no reverse-charge activity.
 */
export function reverseChargeImbalanceWarning(totals: Vat201Totals): string | null {
  const output = toMoney(totals.box3ReverseChargeVat ?? 0);
  const input = toMoney(totals.box10ReverseChargeVat ?? 0);
  if (output === 0 && input === 0) return null;
  if (Math.abs(output - input) <= 0.01) return null;
  return (
    `Reverse-charge output VAT (Box 3 = ${output.toFixed(2)}) does not match the recoverable ` +
    `input VAT (Box 10 = ${input.toFixed(2)}). Confirm both legs are entered — a fully-taxable ` +
    `person normally records the reverse charge on both sides so it nets to nil.`
  );
}

/**
 * T-2012: with an approved explicit import recovery row the automatic import-VAT mirror is off
 * (one row cannot be apportioned over several imports), so a second manual import in the same
 * workpaper is not recovered unless the preparer's row covers it. Returns the warning, or null.
 */
export const IMPORT_RECOVERY_MIRROR_OFF_CODE = "IMPORT_RECOVERY_MIRROR_OFF";
export function importRecoveryMirrorWarning(
  rows: WorkpaperTotalsRow[]
): { code: string; message: string } | null {
  // T-2022 rule: with an approved explicit recovery row the mirror is off. One explicit row
  // obviously covers ONE mirrored Box 6/7 contribution (a single import). Warn when there are two
  // or more non-zero contributions the mirror would otherwise have covered: unpaired imports,
  // import_adjustment rows and manual_adjustment rows on Box 6/7, so a Box 7 adjustment beside an
  // import also warns. A pulled import paired with its generated recovery row is not mirrored and
  // so is not counted.
  const { mirrorParts, hasExplicitBox10 } = analyseVatWorkpaper(rows);
  if (!hasExplicitBox10) return null;
  if (mirrorParts.filter((part) => part.fils !== 0).length < 2) return null;
  return {
    code: IMPORT_RECOVERY_MIRROR_OFF_CODE,
    message:
      "An import recovery row is approved, so the automatic import VAT recovery in Box 13 is off for " +
      "all manual imports in this workpaper. Enter one recovery row per import, covering all the " +
      "recoverable import VAT.",
  };
}

export function defaultVatDueDate(periodEnd: Date | string): Date {
  const dueDate = new Date(periodEnd);
  dueDate.setDate(dueDate.getDate() + 28);
  return dueDate;
}

async function getWorkpaperOrThrow(
  workpaperId: string,
  tx: LedgerTx = db,
  lock = false
): Promise<VatWorkpaper> {
  const query = tx.select().from(vatWorkpapers).where(eq(vatWorkpapers.id, workpaperId)).limit(1);
  const [workpaper] = await (lock ? query.for("update") : query);
  if (!workpaper) throw new NotFoundError("VAT workpaper");
  return workpaper;
}

function withLockedWorkpaper<T>(
  workpaperId: string,
  run: (tx: LedgerTx, workpaper: VatWorkpaper) => Promise<T>,
  writesLedger = false
): Promise<T> {
  return withLedgerTx(async (tx) => {
    if (writesLedger) {
      // Generation takes the company VAT lock before the workpaper lock.
      const { companyId } = await getWorkpaperOrThrow(workpaperId, tx);
      await lockVatReturns(tx, companyId, "shared");
    }
    return run(tx, await getWorkpaperOrThrow(workpaperId, tx, true));
  });
}

function withEditableWorkpaper<T>(
  workpaperId: string,
  run: (tx: LedgerTx, workpaper: VatWorkpaper) => Promise<T>,
  writesLedger = false
): Promise<T> {
  return withLockedWorkpaper(
    workpaperId,
    async (tx, workpaper) => {
      await assertWorkpaperEditable(workpaper, tx);
      return run(tx, workpaper);
    },
    writesLedger
  );
}

async function assertWorkpaperEditable(workpaper: VatWorkpaper, tx: LedgerTx): Promise<void> {
  const status = normalizeWorkpaperStatus(workpaper.status);
  if (status === "locked" || status === "filed") {
    throw new ConflictError(
      "VAT workpaper is locked and cannot be changed",
      "VAT_WORKPAPER_LOCKED"
    );
  }
  if (status === "reviewed") {
    throw new ConflictError(
      "VAT workpaper has been reviewed; send it back to prepared before changing rows",
      "VAT_WORKPAPER_REVIEWED"
    );
  }
  await assertPeriodNotLocked(workpaper.companyId, workpaper.periodEnd, tx);
}

// ─── Row validation (R15-01) ─────────────────────────────────────────────

const RATE_CHECKED_5 = new Set([
  "standard_sale",
  "standard_expense",
  "reverse_charge_output",
  "reverse_charge_input",
  "tourist_refund",
  "import",
]);
const RATE_CHECKED_0 = new Set(["zero_rated_sale", "exempt_sale"]);

function isoDay(d: Date): string {
  return d.toISOString().slice(0, 10);
}

/**
 * A row must fall inside the workpaper period, carry 5% (or 0%) VAT of its taxable amount within
 * one fil unless an override reason is given, name its emirate when standard-rated, and carry a
 * valid TRN when one is given. Throws 422 with a code.
 */
export function validateVatWorkpaperRow(
  workpaper: Pick<VatWorkpaper, "periodStart" | "periodEnd">,
  row: VatWorkpaperRowInput & { vatOverrideReason?: string | null },
  opts: { engineGenerated?: boolean; storedGenerated?: boolean } = {}
): void {
  if (row.documentDate) {
    const d = parseDate(row.documentDate);
    if (!d) {
      throw new DomainError(
        "INVALID_DATE",
        422,
        { field: "documentDate" },
        "documentDate is not a date"
      );
    }
    const day = isoDay(d);
    const from = isoDay(new Date(workpaper.periodStart));
    const to = isoDay(new Date(workpaper.periodEnd));
    if (day < from || day > to) {
      throw new DomainError(
        "ROW_OUTSIDE_PERIOD",
        422,
        { documentDate: day, periodStart: from, periodEnd: to },
        `Row dated ${day} is outside the workpaper period ${from} to ${to}`
      );
    }
  }
  if (row.counterpartyTrn) {
    const t = validateUaeTrn(row.counterpartyTrn);
    if (!t.valid) {
      throw new DomainError(
        "INVALID_TRN",
        422,
        { field: "counterpartyTrn", issue: t.issue },
        `Counterparty TRN: ${t.issue}`
      );
    }
  }
  if (row.rowCategory === "standard_sale") requireEmirate(row.emirate);
  else if (row.emirate && !normalizeEmirate(row.emirate)) {
    throw new DomainError(
      "INVALID_EMIRATE",
      422,
      { emirate: row.emirate },
      `Unknown emirate "${row.emirate}"`
    );
  }
  // T-632: the manual 5% / 0% rate check is for typed rows. Engine rows (pull-from-books) carry
  // figures computed from posted ledger lines (rounding gaps, zero-rated, partial exemptions)
  // and must not abort the whole pull. Only the pull path (engineGenerated) or a stored row whose
  // sourceMethod is "generated" skips it; a client-supplied sourceMethod is rejected on write.
  if (opts.engineGenerated || opts.storedGenerated) return;
  const override = row.vatOverrideReason?.trim();
  const taxableFils = toFils(String(toMoney(row.taxableAmount)), { rounding: "halfUp" });
  const vatFils = toFils(String(toMoney(row.vatAmount)), { rounding: "halfUp" });
  const expected5 = taxableFils === 0 ? 0 : mulRate(Math.abs(taxableFils), "0.05");
  if (row.rowCategory === "import_recovery") {
    // A recovered share of import VAT: never negative, never above 5% of its taxable value.
    if (taxableFils < 0 || vatFils < 0 || vatFils > expected5 + 1) {
      throw new DomainError(
        "VAT_RATE_MISMATCH",
        422,
        { expectedVat: expected5 / 100, vatAmount: vatFils / 100 },
        `Import recovery VAT ${(vatFils / 100).toFixed(2)} must be between 0 and 5% of ` +
          `${(taxableFils / 100).toFixed(2)} (${(expected5 / 100).toFixed(2)}).`
      );
    }
    return;
  }
  const bound = override ? BOUND_VAT_OVERRIDE_REASONS[row.rowCategory] : undefined;
  if (override && bound?.includes(override)) {
    // standard_sale carries a reason only for a VAT-free domestic reverse-charge supply.
    if (row.rowCategory !== "standard_sale" || vatFils === 0) return;
  }
  if (RATE_CHECKED_5.has(row.rowCategory)) {
    // Input-side rows may under-recover (partial exemption) with a reason, never above 5%.
    if (
      override &&
      INPUT_SIDE_CATEGORIES.has(row.rowCategory) &&
      Math.abs(vatFils) <= expected5 + 1
    )
      return;
    if (Math.abs(Math.abs(vatFils) - expected5) > 1) {
      const hint =
        row.rowCategory === "reverse_charge_input" || row.rowCategory === "import"
          ? " For a partial import recovery use the import recovery category."
          : "";
      throw new DomainError(
        "VAT_RATE_MISMATCH",
        422,
        { expectedVat: expected5 / 100, vatAmount: vatFils / 100 },
        `VAT ${(vatFils / 100).toFixed(2)} is not 5% of ${(taxableFils / 100).toFixed(2)} ` +
          `(expected ${(expected5 / 100).toFixed(2)}).${hint}`
      );
    }
  } else if (RATE_CHECKED_0.has(row.rowCategory) && vatFils !== 0) {
    throw new DomainError(
      "VAT_RATE_MISMATCH",
      422,
      { expectedVat: 0, vatAmount: vatFils / 100 },
      "Zero-rated and exempt rows carry no VAT."
    );
  }
}

function scopeWorkpaperCompanyIds(companyIds: string[], companyId?: string): string[] {
  if (companyIds.length === 0) return [];
  if (companyId && !companyIds.includes(companyId)) {
    throw new NotFoundError("VAT workpaper");
  }
  return companyId ? [companyId] : companyIds;
}

const firmClientWorkpaperCompany = eq(companies.companyType, "client");

/** Resolve the firm's client-only list before loading workpaper totals or notes. */
export async function resolveFirmVatWorkpaperListCompanies(
  companyIds: string[],
  companyId?: string
) {
  const scopedCompanyIds = scopeWorkpaperCompanyIds(companyIds, companyId);
  if (scopedCompanyIds.length === 0) return [];
  const rows = await db
    .select({ id: companies.id })
    .from(companies)
    .where(and(inArray(companies.id, scopedCompanyIds), firmClientWorkpaperCompany));
  return rows.map(({ id }) => id);
}

export async function listVatWorkpapers(
  companyIds: string[],
  companyId?: string,
  options: { clientOnly?: boolean } = {}
) {
  const scopedCompanyIds = scopeWorkpaperCompanyIds(companyIds, companyId);
  if (scopedCompanyIds.length === 0) return [];
  const clientOnly = options.clientOnly ?? true;
  const conditions = [
    inArray(vatWorkpapers.companyId, scopedCompanyIds),
    ...(clientOnly ? [firmClientWorkpaperCompany] : []),
  ];
  const rows = await db
    .select({
      id: vatWorkpapers.id,
      companyId: vatWorkpapers.companyId,
      companyName: companies.name,
      periodStart: vatWorkpapers.periodStart,
      periodEnd: vatWorkpapers.periodEnd,
      dueDate: vatWorkpapers.dueDate,
      status: vatWorkpapers.status,
      reviewerUserId: vatWorkpapers.reviewerUserId,
      generatedVatReturnId: vatWorkpapers.generatedVatReturnId,
      totalsSnapshot: vatWorkpapers.totalsSnapshot,
      notes: vatWorkpapers.notes,
      createdBy: vatWorkpapers.createdBy,
      createdAt: vatWorkpapers.createdAt,
      updatedAt: vatWorkpapers.updatedAt,
    })
    .from(vatWorkpapers)
    .innerJoin(companies, eq(companies.id, vatWorkpapers.companyId))
    .where(and(...conditions))
    .orderBy(desc(vatWorkpapers.periodEnd), desc(vatWorkpapers.updatedAt));

  return rows;
}

export interface VatWorkpaperEngineComparison {
  /** VAT 201 Box 14 for the workpaper's period, from computeVat201 (AED); null if not computable. */
  engineBox14PayableTax: number | null;
  /** Workpaper Box 14 minus engine Box 14 (AED); null when the engine figure is null. */
  box14Difference: number | null;
  /**
   * True when the company represents a VAT group: the comparison above is this company only,
   * while the generated return carries the group's figures.
   */
  engineCompanyOnly: boolean;
}

/**
 * T-086: the workpaper's Box 14 is its own sum over approved rows. This returns the engine's
 * Box 14 for the same period so the two can be shown side by side. A 422 from the engine (the
 * period has blocking issues, e.g. a missing emirate) yields null, never 0.
 */
export async function compareWorkpaperBox14ToEngine(
  workpaper: Pick<VatWorkpaper, "companyId" | "periodStart" | "periodEnd">,
  workpaperBox14: number
): Promise<VatWorkpaperEngineComparison> {
  const from = parseDate(workpaper.periodStart);
  const to = parseDate(workpaper.periodEnd);
  const engineCompanyOnly = (await loadVatGroupForRepresentative(workpaper.companyId)) !== null;
  if (!from || !to) {
    return { engineBox14PayableTax: null, box14Difference: null, engineCompanyOnly };
  }
  let engineFils: number;
  try {
    const computation = await computeVat201({
      companyId: workpaper.companyId,
      from: isoDay(from),
      to: isoDay(to),
      includeGroup: false,
    });
    engineFils = computation.boxesFils.box14PayableTax;
  } catch (err) {
    if (err instanceof DomainError && err.httpStatus === 422) {
      return { engineBox14PayableTax: null, box14Difference: null, engineCompanyOnly };
    }
    throw err;
  }
  const workpaperFils = toWorkpaperFils(workpaperBox14);
  return {
    engineBox14PayableTax: filsToNumber(engineFils),
    box14Difference: filsToNumber(workpaperFils - engineFils),
    engineCompanyOnly,
  };
}

/** Adds the engine comparison to a workpaper detail (served by the GET detail routes). */
export async function withEngineBox14<
  T extends {
    workpaper: Pick<VatWorkpaper, "companyId" | "periodStart" | "periodEnd">;
    totals: Vat201Totals;
  },
>(detail: T): Promise<T & VatWorkpaperEngineComparison> {
  const comparison = await compareWorkpaperBox14ToEngine(
    detail.workpaper,
    detail.totals.box14PayableTax ?? 0
  );
  return { ...detail, ...comparison };
}

export async function getVatWorkpaperDetail(workpaperId: string) {
  const workpaper = await getWorkpaperOrThrow(workpaperId);
  const [company] = await db
    .select({ id: companies.id, name: companies.name, trnVatNumber: companies.trnVatNumber })
    .from(companies)
    .where(eq(companies.id, workpaper.companyId))
    .limit(1);

  const [rows, attachments] = await Promise.all([
    db
      .select()
      .from(vatWorkpaperRows)
      .where(eq(vatWorkpaperRows.workpaperId, workpaperId))
      .orderBy(desc(vatWorkpaperRows.createdAt)),
    db
      .select()
      .from(vatWorkpaperAttachments)
      .where(eq(vatWorkpaperAttachments.workpaperId, workpaperId))
      .orderBy(desc(vatWorkpaperAttachments.createdAt)),
  ]);

  return {
    workpaper,
    company: company ?? null,
    rows,
    attachments,
    totals: calculateVatWorkpaperTotals(rows),
    warnings: [importRecoveryMirrorWarning(rows)].filter(
      (w): w is { code: string; message: string } => w !== null
    ),
  };
}

export async function createVatWorkpaper(input: {
  companyId: string;
  periodStart: Date | string;
  periodEnd: Date | string;
  dueDate?: Date | string | null;
  reviewerUserId?: string | null;
  notes?: string | null;
  createdBy: string;
}) {
  const periodStart = parseDate(input.periodStart);
  const periodEnd = parseDate(input.periodEnd);
  if (!periodStart || !periodEnd) throw new ValidationError("Valid VAT period dates are required");
  if (periodEnd < periodStart)
    throw new ValidationError("VAT period end must be after period start");
  await assertPeriodNotLocked(input.companyId, periodEnd);

  const dueDate = parseDate(input.dueDate) ?? defaultVatDueDate(periodEnd);
  const [existing] = await db
    .select()
    .from(vatWorkpapers)
    .where(
      and(
        eq(vatWorkpapers.companyId, input.companyId),
        eq(vatWorkpapers.periodStart, periodStart),
        eq(vatWorkpapers.periodEnd, periodEnd)
      )
    )
    .limit(1);
  if (existing) return existing;

  const [created] = await db
    .insert(vatWorkpapers)
    .values({
      companyId: input.companyId,
      periodStart,
      periodEnd,
      dueDate,
      reviewerUserId: input.reviewerUserId ?? null,
      notes: input.notes ?? null,
      createdBy: input.createdBy,
      totalsSnapshot: emptyVat201Totals(),
    })
    .returning();
  return created;
}

function normalizeRowInput(
  input: VatWorkpaperRowInput,
  defaults?: Partial<VatWorkpaperRowInput>
): VatWorkpaperRowInput {
  const merged = { ...defaults, ...input };
  if (!VAT_WORKPAPER_CATEGORIES.includes(merged.rowCategory as VatWorkpaperCategory)) {
    throw new ValidationError("Unsupported VAT workpaper row category");
  }
  requireAuditReasonForOverride(merged as VatWorkpaperRowInput);
  return merged as VatWorkpaperRowInput;
}

export async function addVatWorkpaperRow(
  workpaperId: string,
  actorUserId: string,
  input: VatWorkpaperRowInput
) {
  return withEditableWorkpaper(workpaperId, (tx, workpaper) =>
    insertVatWorkpaperRow(tx, workpaper, actorUserId, input)
  );
}

async function insertVatWorkpaperRow(
  tx: LedgerTx,
  workpaper: VatWorkpaper,
  actorUserId: string,
  input: VatWorkpaperRowInput
) {
  const workpaperId = workpaper.id;
  if (input.sourceMethod === "generated")
    throw new ValidationError("sourceMethod generated is server-owned");
  const row = normalizeRowInput(input);
  validateVatWorkpaperRow(workpaper, row);
  // R15-02: rows are never auto-approved; approval is a separate, recorded action.
  const status: VatWorkpaperRowStatus = row.status === "excluded" ? "excluded" : "draft";
  const vat201Box = mapVatWorkpaperRowToBox({
    rowCategory: row.rowCategory,
    emirate: row.emirate,
    vat201Box: row.vat201Box,
  });
  const taxableAmount = toMoney(row.taxableAmount);
  const vatAmount = toMoney(row.vatAmount);
  const adjustmentAmount = toMoney(row.adjustmentAmount);
  const grossAmount = toMoney(row.grossAmount ?? taxableAmount + vatAmount + adjustmentAmount);

  const [created] = await tx
    .insert(vatWorkpaperRows)
    .values({
      workpaperId,
      companyId: workpaper.companyId,
      rowCategory: row.rowCategory,
      vat201Box,
      invoiceNumber: row.invoiceNumber ?? null,
      documentDate: parseDate(row.documentDate),
      counterpartyName: row.counterpartyName ?? null,
      counterpartyTrn: row.counterpartyTrn ?? null,
      emirate: row.emirate ?? null,
      taxableAmount,
      vatAmount,
      adjustmentAmount,
      grossAmount,
      status,
      sourceMethod: row.sourceMethod ?? "manual",
      sourceDocumentType: row.sourceDocumentType ?? null,
      sourceDocumentId: row.sourceDocumentId ?? null,
      notes: row.notes ?? null,
      auditReason: row.auditReason ?? null,
      vatOverrideReason: row.vatOverrideReason ?? null,
      reviewedBy: null,
      reviewedAt: null,
      createdBy: actorUserId,
    })
    .returning();

  await refreshWorkpaperTotals(tx, workpaperId);
  return created;
}

export async function updateVatWorkpaperRow(
  workpaperId: string,
  rowId: string,
  actorUserId: string,
  input: Partial<VatWorkpaperRowInput>
) {
  return withEditableWorkpaper(workpaperId, async (tx, workpaper) => {
    const [existing] = await tx
      .select()
      .from(vatWorkpaperRows)
      .where(and(eq(vatWorkpaperRows.id, rowId), eq(vatWorkpaperRows.workpaperId, workpaperId)))
      .limit(1);
    if (!existing) throw new NotFoundError("VAT workpaper row");

    const merged = normalizeRowInput(
      {
        rowCategory: (input.rowCategory ?? existing.rowCategory) as VatWorkpaperCategory,
        vat201Box: input.vat201Box ?? existing.vat201Box,
        emirate: input.emirate ?? existing.emirate,
        auditReason: input.auditReason ?? existing.auditReason,
      },
      existing as unknown as VatWorkpaperRowInput
    );

    // T-2010: a client may never mark a row as engine-generated.
    if (input.sourceMethod === "generated" && existing.sourceMethod !== "generated")
      throw new ValidationError("sourceMethod generated is server-owned");
    const patchedVat =
      "vatAmount" in input ? toMoney(input.vatAmount) : toMoney(existing.vatAmount);
    const patchedTaxable =
      "taxableAmount" in input ? toMoney(input.taxableAmount) : toMoney(existing.taxableAmount);
    const patchedReason =
      "vatOverrideReason" in input
        ? ((input as { vatOverrideReason?: string | null }).vatOverrideReason ?? null)
        : existing.vatOverrideReason;
    // Edits that leave the rate-relevant fields alone (status, notes, approve/exclude) must not
    // re-run the rate check on a stored row.
    const rateFieldsUnchanged =
      merged.rowCategory === existing.rowCategory &&
      patchedVat === toMoney(existing.vatAmount) &&
      patchedTaxable === toMoney(existing.taxableAmount) &&
      (patchedReason ?? null) === (existing.vatOverrideReason ?? null);
    validateVatWorkpaperRow(
      workpaper,
      {
        ...(existing as unknown as VatWorkpaperRowInput),
        ...input,
        rowCategory: merged.rowCategory,
        documentDate:
          "documentDate" in input ? input.documentDate : (existing.documentDate as Date | null),
        vatOverrideReason: patchedReason,
      },
      { storedGenerated: rateFieldsUnchanged }
    );
    // T-750: generated rows pair by (category, source document); changing those fields through
    // PATCH would bypass the delete guard, so they are frozen on generated rows.
    if (existing.sourceMethod === "generated") {
      for (const key of [
        "rowCategory",
        "sourceMethod",
        "sourceDocumentId",
        "sourceDocumentType",
      ] as const) {
        if (key in input && (input[key] ?? null) !== (existing[key] ?? null))
          throw new ConflictError(
            `A row pulled from the books cannot change its ${key}. Exclude it instead.`
          );
      }
    }
    const status = input.status ?? (existing.status as VatWorkpaperRowStatus);
    const vat201Box = mapVatWorkpaperRowToBox({
      rowCategory: merged.rowCategory,
      emirate: input.emirate ?? existing.emirate,
      vat201Box: input.vat201Box ?? existing.vat201Box,
    });

    const update: Record<string, unknown> = {
      updatedAt: new Date(),
      vat201Box,
    };
    for (const key of [
      "rowCategory",
      "invoiceNumber",
      "counterpartyName",
      "counterpartyTrn",
      "emirate",
      "sourceMethod",
      "sourceDocumentType",
      "sourceDocumentId",
      "notes",
      "auditReason",
    ] as const) {
      if (key in input) update[key] = input[key] ?? null;
    }
    if ("vatOverrideReason" in input)
      update.vatOverrideReason =
        (input as { vatOverrideReason?: string | null }).vatOverrideReason ?? null;
    if ("documentDate" in input) update.documentDate = parseDate(input.documentDate);
    if ("taxableAmount" in input) update.taxableAmount = toMoney(input.taxableAmount);
    if ("vatAmount" in input) update.vatAmount = toMoney(input.vatAmount);
    if ("adjustmentAmount" in input) update.adjustmentAmount = toMoney(input.adjustmentAmount);
    if ("grossAmount" in input) update.grossAmount = toMoney(input.grossAmount);
    if ("status" in input) {
      update.status = status;
      update.reviewedBy = status === "approved" || status === "excluded" ? actorUserId : null;
      update.reviewedAt = status === "approved" || status === "excluded" ? new Date() : null;
    }

    const [updated] = await tx
      .update(vatWorkpaperRows)
      .set(update)
      .where(and(eq(vatWorkpaperRows.id, rowId), eq(vatWorkpaperRows.workpaperId, workpaperId)))
      .returning();

    await refreshWorkpaperTotals(tx, workpaperId);
    return updated;
  });
}

/**
 * Permanently remove a VAT workpaper row (and any evidence attached to it), then
 * recalculate the workpaper totals. Used by the grid's Delete action so a wrong
 * row can be removed outright, not just excluded.
 */
export async function deleteVatWorkpaperRow(
  workpaperId: string,
  rowId: string,
  /**
   * T-703: called inside the transaction, on the row this call loaded, for every row, before
   * anything is changed (the firm route re-checks the link here).
   */
  authorizeRow?: (tx: LedgerTx) => Promise<void>
) {
  return withEditableWorkpaper(
    workpaperId,
    async (tx, workpaper) => {
      const [existing] = await tx
        .select()
        .from(vatWorkpaperRows)
        .where(and(eq(vatWorkpaperRows.id, rowId), eq(vatWorkpaperRows.workpaperId, workpaperId)))
        .limit(1);
      if (!existing) throw new NotFoundError("VAT workpaper row");
      if (authorizeRow) await authorizeRow(tx);

      // C1 (RM5): a posted manual row lives on as its invoice or bill; that document is corrected
      // through its own flow (void / credit note), so the row is kept while the document is live.
      if (existing.sourceMethod === "manual" && existing.sourceDocumentId) {
        const live =
          existing.sourceDocumentType === "invoice"
            ? await ledgerQueryable(tx).query(
                `SELECT number AS ref FROM invoices WHERE id = $1 AND company_id = $2
                AND status NOT IN ('void', 'cancelled')`,
                [existing.sourceDocumentId, existing.companyId]
              )
            : await ledgerQueryable(tx).query(
                `SELECT COALESCE(bill_number, id::text) AS ref FROM vendor_bills
              WHERE id = $1 AND company_id = $2 AND status NOT IN ('void', 'rejected')`,
                [existing.sourceDocumentId, existing.companyId]
              );
        if (live.rows[0]) {
          throw new ConflictError(
            `This row was posted as ${existing.sourceDocumentType} ${String(live.rows[0].ref)}. ` +
              `Void or reject that ${existing.sourceDocumentType} first, then delete the row.`
          );
        }
      }

      // T-750: a pulled import and its generated Box 10 recovery row are paired by source
      // document. Deleting either leaves the other to fall back to the 100% Box 13 mirror (or
      // orphans the recovery), and a re-pull skips the document (already pulled) so nothing is
      // recreated. Refuse while the partner exists; the preparer excludes the row instead.
      if (
        existing.sourceMethod === "generated" &&
        existing.sourceDocumentId &&
        (existing.rowCategory === "reverse_charge_input" ||
          existing.rowCategory === "import_recovery" ||
          existing.rowCategory === "import")
      ) {
        const [partner] = await tx
          .select({ id: vatWorkpaperRows.id })
          .from(vatWorkpaperRows)
          .where(
            and(
              eq(vatWorkpaperRows.workpaperId, workpaperId),
              existing.rowCategory === "import"
                ? inArray(vatWorkpaperRows.rowCategory, ["reverse_charge_input", "import_recovery"])
                : eq(vatWorkpaperRows.rowCategory, "import"),
              eq(vatWorkpaperRows.sourceMethod, "generated"),
              eq(vatWorkpaperRows.sourceDocumentId, existing.sourceDocumentId)
            )
          )
          .limit(1);
        if (partner) {
          throw new ConflictError(
            "This row is paired with its generated import / Box 10 recovery row from the books. " +
              "Deleting it would change the Box 13 recovery. Exclude the row instead."
          );
        }
      }

      // If this row was posted to the ledger, reverse it (delete the linked journal
      // entry) so deleting the row doesn't leave an orphaned GL entry behind.
      if (existing.journalEntryId) {
        // Posted entries are never deleted: reverse through the ledger kernel.
        await reverseBySource(
          existing.companyId,
          "vat_workpaper_row",
          rowId,
          { reason: "VAT workpaper row deleted" },
          { actorId: workpaper.createdBy, companyId: existing.companyId, tx }
        );
      }

      // Remove attached evidence first (avoids orphaned attachment rows / FK issues).
      await tx
        .delete(vatWorkpaperAttachments)
        .where(
          and(
            eq(vatWorkpaperAttachments.rowId, rowId),
            eq(vatWorkpaperAttachments.workpaperId, workpaperId)
          )
        );
      await tx
        .delete(vatWorkpaperRows)
        .where(and(eq(vatWorkpaperRows.id, rowId), eq(vatWorkpaperRows.workpaperId, workpaperId)));

      await refreshWorkpaperTotals(tx, workpaperId);
      return { id: rowId };
    },
    true
  );
}

/**
 * Post a manually-entered VAT row to the books so it shows up across the journal, P&L, balance
 * sheet and VAT 201.
 *
 * C1 (RM5): the row reaches the books as the document that owns its receivable or payable, never
 * as a bare journal on 1040 / 2010 (the aging could never tie and the receivable could never be
 * receipted). A sales row issues a customer invoice (Dr A/R, Cr revenue, Cr output VAT, through
 * the invoice posting service); a purchase, reverse-charge or import row creates the supplier
 * bill, pending approval, which posts Dr expense, Dr input VAT, Cr A/P (and the self-assessed
 * output VAT) when it is approved through the bill approval flow. The row is linked to the
 * document (source_document_type / _id) so a later pull from the books does not count it twice.
 *
 * Guards: only manual rows (rows pulled from the books are already in the ledger — posting would
 * double-count); not already posted; not excluded; a postable category; period not locked.
 */
export async function postVatWorkpaperRowToLedger(
  workpaperId: string,
  rowId: string,
  actorUserId: string,
  /**
   * T-760: called inside the transaction, after the row is reloaded under the workpaper lock and
   * before anything is posted (the firm route re-checks the client link's ledger.post level).
   * Company routes pass nothing.
   */
  authorize?: (tx: LedgerTx) => Promise<void>
) {
  return withEditableWorkpaper(
    workpaperId,
    async (tx, workpaper) => {
      const [row] = await tx
        .select()
        .from(vatWorkpaperRows)
        .where(and(eq(vatWorkpaperRows.id, rowId), eq(vatWorkpaperRows.workpaperId, workpaperId)))
        .limit(1);
      if (!row) throw new NotFoundError("VAT workpaper row");
      if (authorize) await authorize(tx);

      if (row.journalEntryId || (row.sourceMethod === "manual" && row.sourceDocumentId)) {
        throw new ConflictError("This row is already posted to the ledger.");
      }
      if (row.sourceMethod !== "manual") {
        throw new ValidationError(
          "Only manually entered rows can be posted. Rows pulled from the books are already in the ledger."
        );
      }
      if (row.status === "excluded") {
        throw new ValidationError("Excluded rows are not posted to the ledger.");
      }
      if (!isPostableVatCategory(row.rowCategory)) {
        throw new ValidationError(
          `${row.rowCategory} rows aren't posted to the ledger automatically. Sales (standard/zero-rated/exempt), ` +
            "standard expenses, reverse-charge and imports post as invoices and bills."
        );
      }

      const companyId = workpaper.companyId;
      const netFils = toFils(String(row.taxableAmount ?? 0), { rounding: "halfUp" });
      const vatFils = toFils(String(row.vatAmount ?? 0), { rounding: "halfUp" });
      if (netFils <= 0) {
        throw new ValidationError("Taxable amount must be greater than zero to post.");
      }
      // A dateless row belongs to the VAT period being worked, not "today" — posting
      // to today could land it in the wrong return. Fall back to the period end.
      const date = (row.documentDate ? new Date(row.documentDate) : new Date(workpaper.periodEnd))
        .toISOString()
        .slice(0, 10);
      await assertPeriodNotLocked(companyId, date, tx);
      const trn = validateUaeTrn(row.counterpartyTrn);
      const counterpartyTrn = trn.valid ? trn.trn : null;
      const description = (
        row.invoiceNumber ? `VAT ${row.rowCategory} ${row.invoiceNumber}` : `VAT ${row.rowCategory}`
      ).slice(0, 500);

      // T-633: invoices and bills derive VAT from a rate, so a row is only postable when its own
      // VAT is exactly what a supported rate (5% standard, 0% zero-rated/exempt) produces on its
      // net. Otherwise the journal would carry a different VAT line than the workpaper and the
      // VAT 201. Refuse rather than silently re-derive.
      const postsAtStandardRate =
        row.rowCategory === "standard_sale" ||
        row.rowCategory === "standard_expense" ||
        ((row.rowCategory === "reverse_charge_input" || row.rowCategory === "import") &&
          vatFils > 0);
      const expectedVatFils = postsAtStandardRate ? mulRate(netFils, "0.05") : 0;
      // Import VAT is the customs-declared amount (Box 6), carried on the bill as
      // import_vat_amount, so it is not rate-checked.
      if (row.rowCategory !== "import" && vatFils !== expectedVatFils) {
        throw new DomainError(
          "VAT_POSTING_AMOUNT_MISMATCH",
          422,
          { expectedVat: expectedVatFils / 100, vatAmount: vatFils / 100 },
          `Row VAT ${(vatFils / 100).toFixed(2)} does not match the ${postsAtStandardRate ? "5%" : "0%"} ` +
            `rate on ${(netFils / 100).toFixed(2)} (${(expectedVatFils / 100).toFixed(2)}). ` +
            "Posting would put a different VAT amount in the ledger than the workpaper shows; " +
            "correct the row, or enter the invoice or bill directly."
        );
      }

      const isPurchase =
        row.rowCategory === "standard_expense" ||
        row.rowCategory === "reverse_charge_input" ||
        row.rowCategory === "import";
      if (isPurchase) {
        const selfAssessed = row.rowCategory !== "standard_expense";
        const created = await createBill({
          companyId,
          actorId: actorUserId,
          status: "pending",
          origin: "vat_workpaper",
          originRef: rowId,
          tx,
          input: {
            vendor_name: (row.counterpartyName || "VAT workpaper supplier").slice(0, 255),
            vendor_trn: counterpartyTrn,
            bill_number: row.invoiceNumber ?? null,
            bill_date: date,
            notes: `Posted from VAT workpaper row ${rowId}`,
            reverse_charge: row.rowCategory === "reverse_charge_input",
            is_import: row.rowCategory === "import",
            ...(row.rowCategory === "import" ? { import_vat_amount: vatFils } : {}),
            line_items: [
              {
                description,
                quantity: 1,
                unit_price: netFils,
                vat_rate: vatFils > 0 ? 5 : 0,
                vat_supply_type: selfAssessed
                  ? "reverse_charge"
                  : vatFils > 0
                    ? "standard_rated"
                    : "zero_rated",
              },
            ],
          } as Parameters<typeof createBill>[0]["input"],
        });
        await tx
          .update(vatWorkpaperRows)
          .set({
            sourceDocumentType: "bill",
            sourceDocumentId: created.bill.id,
            updatedAt: new Date(),
          })
          .where(eq(vatWorkpaperRows.id, rowId));
        return {
          journalEntryId: null,
          documentType: "bill" as const,
          documentId: created.bill.id,
          status: "pending_approval" as const,
        };
      }

      const supplyType =
        row.rowCategory === "zero_rated_sale"
          ? "zero_rated"
          : row.rowCategory === "exempt_sale"
            ? "exempt"
            : "standard_rated";
      const draft = await createDraftInvoice(
        companyId,
        {
          customerName: (row.counterpartyName || "VAT workpaper customer").slice(0, 255),
          customerTrn: counterpartyTrn,
          date,
          placeOfSupplyEmirate: row.emirate ?? null,
          notes: `Posted from VAT workpaper row ${rowId}`,
          lines: [
            {
              description,
              quantity: 1,
              unitPrice: netFils,
              vatRate: supplyType === "standard_rated" ? 0.05 : 0,
              vatSupplyType: supplyType,
            },
          ],
        },
        actorUserId,
        tx
      );
      const issued = await issueInvoiceInTx(tx, draft.id, companyId, actorUserId, "sent");
      const [je] = await tx
        .select({ id: journalEntries.id })
        .from(journalEntries)
        .where(
          and(
            eq(journalEntries.companyId, companyId),
            eq(journalEntries.source, "invoice"),
            eq(journalEntries.sourceId, issued.invoice.id)
          )
        )
        .limit(1);
      await tx
        .update(vatWorkpaperRows)
        .set({
          sourceDocumentType: "invoice",
          sourceDocumentId: issued.invoice.id,
          journalEntryId: je?.id ?? null,
          updatedAt: new Date(),
        })
        .where(eq(vatWorkpaperRows.id, rowId));
      return {
        journalEntryId: je?.id ?? null,
        documentType: "invoice" as const,
        documentId: issued.invoice.id,
        status: "posted" as const,
      };
    },
    true
  );
}

export async function scanVatWorkpaperEvidence(
  workpaperId: string,
  actorUserId: string,
  attachment: VatWorkpaperAttachmentInput,
  draftRow: VatWorkpaperRowInput
) {
  return withEditableWorkpaper(workpaperId, async (tx, workpaper) => {
    const row = await insertVatWorkpaperRow(tx, workpaper, actorUserId, {
      ...draftRow,
      status: "draft",
      sourceMethod: "ocr",
    });

    const [createdAttachment] = await tx
      .insert(vatWorkpaperAttachments)
      .values({
        workpaperId,
        rowId: row.id,
        fileName: attachment.fileName,
        mimeType: attachment.mimeType,
        filePath: attachment.filePath ?? null,
        extractedText: attachment.extractedText ?? null,
        extractionJson: attachment.extractionJson ?? {},
        uploadedBy: actorUserId,
      })
      .returning();

    return { row, attachment: createdAttachment };
  });
}

export async function recalculateVatWorkpaper(workpaperId: string) {
  return withLockedWorkpaper(workpaperId, (tx) => refreshWorkpaperTotals(tx, workpaperId));
}

/**
 * T-2010: approved import_recovery VAT cannot exceed the approved import (Box 6) + import adjustment
 * (Box 7) VAT in the same workpaper. Throws 422, which rolls the write back.
 */
export function assertImportRecoveryWithinImportVat(
  rows: Array<
    Pick<VatWorkpaperRow, "rowCategory" | "status" | "vatAmount"> & {
      vat201Box?: string | null;
      adjustmentAmount?: string | number | null;
      taxableAmount?: string | number | null;
      sourceMethod?: string | null;
      sourceDocumentId?: string | null;
      invoiceNumber?: string | null;
      vatOverrideReason?: string | null;
    }
  >
): void {
  // A pulled import whose generated recovery partner (same source document) exists is already
  // recovered by that row, so its VAT is not headroom for a manual recovery.
  // T-2012: only an APPROVED partner pairs (an excluded one is not counted in the totals either).
  const pairedDocs = new Set<string>();
  const partnerVat = new Map<string, number>();
  const docInvoiceNo = new Map<string, string>();
  const docImportVat = new Map<string, number>();
  const importInvoiceNo = new Map<string, string>();
  for (const row of rows) {
    if (row.status !== "approved") continue;
    if (
      row.sourceMethod === "generated" &&
      row.sourceDocumentId &&
      (row.rowCategory === "reverse_charge_input" || row.rowCategory === "import_recovery")
    ) {
      pairedDocs.add(row.sourceDocumentId);
      if (row.invoiceNumber) docInvoiceNo.set(row.sourceDocumentId, row.invoiceNumber);
      partnerVat.set(
        row.sourceDocumentId,
        (partnerVat.get(row.sourceDocumentId) ?? 0) + toWorkpaperFils(row.vatAmount)
      );
    }
    if (row.sourceMethod === "generated" && row.sourceDocumentId && row.rowCategory === "import") {
      if (row.invoiceNumber) importInvoiceNo.set(row.sourceDocumentId, row.invoiceNumber);
      docImportVat.set(
        row.sourceDocumentId,
        (docImportVat.get(row.sourceDocumentId) ?? 0) + toWorkpaperFils(row.vatAmount)
      );
    }
  }
  // T-2012: a generated recovery partner is capped by its own document's approved import VAT.
  // Reverse-charge service bills have no generated import row and are not affected.
  for (const [doc, vat] of partnerVat) {
    const importOfDoc = docImportVat.get(doc);
    // T-2022: the partner row may carry no invoice number; fall back to the paired import's.
    const invoiceNo = docInvoiceNo.get(doc) ?? importInvoiceNo.get(doc) ?? null;
    if (importOfDoc !== undefined && vat > Math.max(0, importOfDoc)) {
      throw new DomainError(
        "IMPORT_RECOVERY_EXCEEDS_IMPORT_VAT",
        422,
        {
          recoveryVat: vat / 100,
          importVat: importOfDoc / 100,
          sourceDocumentId: doc,
          invoiceNumber: invoiceNo,
        },
        `Generated import recovery VAT (${(vat / 100).toFixed(2)}) exceeds the approved import ` +
          `VAT of the same document (${(importOfDoc / 100).toFixed(2)}), source document ${doc}` +
          `${invoiceNo ? ` (${invoiceNo})` : ""}.`
      );
    }
  }
  let recovery = 0;
  let importVat = 0;
  for (const row of rows) {
    if (row.status !== "approved") continue;
    if (isImportRecoveryRow(row)) recovery += toWorkpaperFils(row.vatAmount);
    else if (row.rowCategory === "manual_adjustment") {
      // Same amount precedence as calculateVatWorkpaperTotals.
      if (row.vat201Box === "box6ImportsVat" || row.vat201Box === "box7ImportsAdjVat")
        importVat +=
          toWorkpaperFils(row.adjustmentAmount) ||
          toWorkpaperFils(row.vatAmount) ||
          toWorkpaperFils(row.taxableAmount);
    } else if (row.rowCategory === "import" || row.rowCategory === "import_adjustment") {
      if (
        row.sourceMethod === "generated" &&
        row.sourceDocumentId &&
        pairedDocs.has(row.sourceDocumentId)
      )
        continue;
      importVat += toWorkpaperFils(row.vatAmount);
    }
  }
  if (recovery > 0 && recovery > importVat) {
    throw new DomainError(
      "IMPORT_RECOVERY_EXCEEDS_IMPORT_VAT",
      422,
      { recoveryVat: recovery / 100, importVat: importVat / 100 },
      `Approved import recovery VAT (${(recovery / 100).toFixed(2)}) exceeds the approved import ` +
        `VAT in Box 6 and Box 7 not already recovered (${(importVat / 100).toFixed(2)}).`
    );
  }
}

async function refreshWorkpaperTotals(tx: LedgerTx, workpaperId: string) {
  const rows = await tx
    .select()
    .from(vatWorkpaperRows)
    .where(eq(vatWorkpaperRows.workpaperId, workpaperId));
  assertImportRecoveryWithinImportVat(rows);
  const totals = calculateVatWorkpaperTotals(rows);
  const [updated] = await tx
    .update(vatWorkpapers)
    .set({ totalsSnapshot: totals, updatedAt: new Date() })
    .where(eq(vatWorkpapers.id, workpaperId))
    .returning();
  return { workpaper: updated, totals };
}

/**
 * Bulk variant of addVatWorkpaperRow: one insert, one recalculation. Used by
 * the books-pull and .xlsx import paths where dozens of rows land at once.
 */
export async function addVatWorkpaperRowsBulk(
  workpaperId: string,
  actorUserId: string,
  inputs: VatWorkpaperRowInput[]
) {
  return withEditableWorkpaper(workpaperId, (tx, workpaper) =>
    insertVatWorkpaperRows(tx, workpaper, actorUserId, inputs)
  );
}

async function insertVatWorkpaperRows(
  tx: LedgerTx,
  workpaper: VatWorkpaper,
  actorUserId: string,
  inputs: VatWorkpaperRowInput[],
  opts: { engineGenerated?: boolean } = {}
) {
  const workpaperId = workpaper.id;
  if (inputs.length === 0) return [];

  const values = inputs.map((input, index) => {
    if (!opts.engineGenerated && input.sourceMethod === "generated")
      throw new ValidationError("sourceMethod generated is server-owned");
    const row = normalizeRowInput(input);
    try {
      validateVatWorkpaperRow(workpaper, row, { engineGenerated: opts.engineGenerated });
    } catch (err) {
      if (err instanceof DomainError) {
        throw new DomainError(
          err.code,
          err.statusCode,
          { ...((err.details as object) ?? {}), rowIndex: index },
          err.message
        );
      }
      throw err;
    }
    const status: VatWorkpaperRowStatus = row.status === "excluded" ? "excluded" : "draft";
    const vat201Box = mapVatWorkpaperRowToBox({
      rowCategory: row.rowCategory,
      emirate: row.emirate,
      vat201Box: row.vat201Box,
    });
    const taxableAmount = toMoney(row.taxableAmount);
    const vatAmount = toMoney(row.vatAmount);
    const adjustmentAmount = toMoney(row.adjustmentAmount);
    const grossAmount = toMoney(row.grossAmount ?? taxableAmount + vatAmount + adjustmentAmount);
    return {
      workpaperId,
      companyId: workpaper.companyId,
      rowCategory: row.rowCategory,
      vat201Box,
      invoiceNumber: row.invoiceNumber ?? null,
      documentDate: parseDate(row.documentDate),
      counterpartyName: row.counterpartyName ?? null,
      counterpartyTrn: row.counterpartyTrn ?? null,
      emirate: row.emirate ?? null,
      taxableAmount,
      vatAmount,
      adjustmentAmount,
      grossAmount,
      status,
      sourceMethod: row.sourceMethod ?? "manual",
      sourceDocumentType: row.sourceDocumentType ?? null,
      sourceDocumentId: row.sourceDocumentId ?? null,
      notes: row.notes ?? null,
      auditReason: row.auditReason ?? null,
      vatOverrideReason: row.vatOverrideReason ?? null,
      reviewedBy: null,
      reviewedAt: null,
      createdBy: actorUserId,
    };
  });

  const created = await tx.insert(vatWorkpaperRows).values(values).returning();
  await refreshWorkpaperTotals(tx, workpaperId);
  return created;
}

// ─── Pull-from-books ─────────────────────────────────────────────────────────

export interface BookInvoice {
  id: string;
  number?: string | null;
  date: Date | string;
  status: string;
  customerName?: string | null;
  customerTrn?: string | null;
  placeOfSupplyEmirate?: string | null;
}

export interface BookInvoiceLine {
  invoiceId: string;
  quantity: number;
  unitPrice: number;
  vatRate?: number | null;
  vatSupplyType?: string | null;
}

export interface BookReceipt {
  id: string;
  date?: Date | string | null;
  createdAt?: Date | string | null;
  posted?: boolean | null;
  merchant?: string | null;
  amount?: number | string | null;
  vatAmount?: number | string | null;
  reverseCharge?: boolean | null;
}

const PULL_AUDIT_NOTE = "Pulled from books";

function withinPeriod(value: Date | string | null | undefined, start: Date, end: Date): boolean {
  const date = parseDate(value ?? null);
  return !!date && date >= start && date <= end;
}

/**
 * Maps a period's issued invoices and posted receipts onto workpaper rows.
 * Mirrors the categorization in the VAT 201 generator (vat.routes.ts):
 * zero-rated when the line says so or carries a 0% rate, exempt when marked,
 * standard otherwise; reverse-charge receipts go to Box 10's category.
 * Rows land as drafts so the accountant reviews instead of re-typing.
 */
export function mapBooksToVatWorkpaperRows(input: {
  invoices: BookInvoice[];
  invoiceLines: BookInvoiceLine[];
  receipts: BookReceipt[];
  companyEmirate: string;
  periodStart: Date;
  periodEnd: Date;
  existingSourceIds: Set<string>;
  defaultVatRate?: number;
}): VatWorkpaperRowInput[] {
  const {
    invoices,
    invoiceLines,
    receipts,
    companyEmirate,
    periodStart,
    periodEnd,
    existingSourceIds,
  } = input;
  const vatRateFallback = input.defaultVatRate ?? 0.05;
  const rows: VatWorkpaperRowInput[] = [];

  const linesByInvoice = new Map<string, BookInvoiceLine[]>();
  for (const line of invoiceLines) {
    const list = linesByInvoice.get(line.invoiceId) ?? [];
    list.push(line);
    linesByInvoice.set(line.invoiceId, list);
  }

  for (const invoice of invoices) {
    if (existingSourceIds.has(invoice.id)) continue;
    if (invoice.status === "void" || invoice.status === "draft" || invoice.status === "cancelled")
      continue;
    if (!withinPeriod(invoice.date, periodStart, periodEnd)) continue;

    let standardAmount = 0;
    let standardVat = 0;
    let zeroRatedAmount = 0;
    let exemptAmount = 0;
    for (const line of linesByInvoice.get(invoice.id) ?? []) {
      const lineAmount = toMoney(line.quantity * line.unitPrice);
      // R07-03: the shared classifier is the only truth table (out of scope -> no row).
      const family = classifySupply({
        supplyType: line.vatSupplyType,
        vatRate: line.vatRate ?? vatRateFallback,
      }).vat201Family;
      if (family === "exempt") {
        exemptAmount += lineAmount;
      } else if (family === "zero_rated") {
        zeroRatedAmount += lineAmount;
      } else if (family === "standard") {
        standardAmount += lineAmount;
        standardVat += toMoney(lineAmount * (line.vatRate ?? vatRateFallback));
      }
    }

    const base = {
      invoiceNumber: invoice.number ?? null,
      documentDate: invoice.date,
      counterpartyName: invoice.customerName ?? null,
      counterpartyTrn: invoice.customerTrn ?? null,
      // Place of supply of the invoice; the company emirate is only a fallback for legacy
      // pure-data callers and is never used for book pulls (which go through the VAT engine).
      emirate: invoice.placeOfSupplyEmirate ?? companyEmirate ?? null,
      status: "draft" as const,
      sourceMethod: "generated" as const,
      sourceDocumentType: "invoice",
      sourceDocumentId: invoice.id,
      notes: PULL_AUDIT_NOTE,
    };
    if (standardAmount > 0 || standardVat > 0) {
      rows.push({
        ...base,
        rowCategory: "standard_sale",
        taxableAmount: toMoney(standardAmount),
        vatAmount: toMoney(standardVat),
      });
    }
    if (zeroRatedAmount > 0) {
      rows.push({
        ...base,
        rowCategory: "zero_rated_sale",
        taxableAmount: toMoney(zeroRatedAmount),
        vatAmount: 0,
      });
    }
    if (exemptAmount > 0) {
      rows.push({
        ...base,
        rowCategory: "exempt_sale",
        taxableAmount: toMoney(exemptAmount),
        vatAmount: 0,
      });
    }
  }

  for (const receipt of receipts) {
    if (existingSourceIds.has(receipt.id)) continue;
    if (!receipt.posted) continue;
    if (!withinPeriod(receipt.date ?? receipt.createdAt, periodStart, periodEnd)) continue;

    rows.push({
      rowCategory: receipt.reverseCharge ? "reverse_charge_input" : "standard_expense",
      invoiceNumber: null,
      documentDate: receipt.date ?? receipt.createdAt ?? null,
      counterpartyName: receipt.merchant ?? null,
      counterpartyTrn: null,
      emirate: companyEmirate,
      taxableAmount: toMoney(receipt.amount),
      vatAmount: toMoney(receipt.vatAmount),
      status: "draft",
      sourceMethod: "generated",
      sourceDocumentType: "receipt",
      sourceDocumentId: receipt.id,
      notes: PULL_AUDIT_NOTE,
    });
  }

  return rows;
}

/**
 * Contribution from the VAT engine -> workpaper row inputs (R07-03: the firm workspace reads the
 * same engine as the VAT 201, never its own classification).
 */
export function rowsFromContribution(c: {
  sourceType: string;
  sourceId: string;
  reference: string | null;
  date: string;
  counterparty: string | null;
  counterpartyTrn: string | null;
  emirate: string | null;
  boxes: Record<string, number | undefined>;
}): VatWorkpaperRowInput[] {
  const f = (k: string) => (c.boxes[k] ?? 0) / 100;
  const base = {
    invoiceNumber: c.reference,
    documentDate: c.date,
    counterpartyName: c.counterparty,
    counterpartyTrn:
      c.counterpartyTrn && validateUaeTrn(c.counterpartyTrn).valid ? c.counterpartyTrn : null,
    status: "draft" as const,
    sourceMethod: "generated" as const,
    sourceDocumentType: c.sourceType,
    sourceDocumentId: c.sourceId,
    notes: PULL_AUDIT_NOTE,
  };
  const out: VatWorkpaperRowInput[] = [];
  const box1 = Object.entries(EMIRATE_BOX_PREFIX).find(
    ([, p]) => (c.boxes[`${p}Amount`] ?? 0) !== 0 || (c.boxes[`${p}Vat`] ?? 0) !== 0
  );
  if (box1) {
    const [emirate, p] = box1;
    const amount = f(`${p}Amount`);
    const vat = f(`${p}Vat`);
    out.push({
      ...base,
      rowCategory: "standard_sale",
      emirate,
      taxableAmount: amount,
      vatAmount: vat,
      vatOverrideReason:
        vat === 0 && amount !== 0 ? "Domestic reverse-charge supply: no VAT charged" : null,
    });
  }
  if (f("box4ZeroRatedAmount"))
    out.push({
      ...base,
      rowCategory: "zero_rated_sale",
      taxableAmount: f("box4ZeroRatedAmount"),
      vatAmount: 0,
    });
  if (f("box5ExemptAmount"))
    out.push({
      ...base,
      rowCategory: "exempt_sale",
      taxableAmount: f("box5ExemptAmount"),
      vatAmount: 0,
    });
  if (f("box6ImportsAmount") || f("box6ImportsVat")) {
    out.push({
      ...base,
      rowCategory: "import",
      taxableAmount: f("box6ImportsAmount"),
      vatAmount: f("box6ImportsVat"),
      vatOverrideReason: "Customs import VAT",
    });
    // The engine's Box 10 share of the import (recoverable part only); written even when nil so
    // the workpaper totals do not mirror 100% of the import VAT as recoverable.
    out.push({
      ...base,
      rowCategory: "reverse_charge_input",
      taxableAmount: f("box10ReverseChargeAmount"),
      vatAmount: f("box10ReverseChargeVat"),
      vatOverrideReason: IMPORT_RECOVERY_REASON,
    });
  } else {
    if (f("box3ReverseChargeAmount") || f("box3ReverseChargeVat"))
      out.push({
        ...base,
        rowCategory: "reverse_charge_output",
        taxableAmount: f("box3ReverseChargeAmount"),
        vatAmount: f("box3ReverseChargeVat"),
      });
    if (f("box10ReverseChargeAmount") || f("box10ReverseChargeVat"))
      out.push({
        ...base,
        rowCategory: "reverse_charge_input",
        taxableAmount: f("box10ReverseChargeAmount"),
        vatAmount: f("box10ReverseChargeVat"),
        vatOverrideReason: "Recoverable share of reverse-charge VAT",
      });
  }
  if (f("box9ExpensesAmount") || f("box9ExpensesVat"))
    out.push({
      ...base,
      rowCategory: "standard_expense",
      taxableAmount: f("box9ExpensesAmount"),
      vatAmount: f("box9ExpensesVat"),
      vatOverrideReason: "Recoverable input VAT as posted",
    });
  // Adjustment columns (bad-debt relief, journal adjustments, corrections, apportionment).
  for (const [key, value] of Object.entries(c.boxes)) {
    if (!value) continue;
    if (
      /Adj$/.test(key) ||
      key === "box2TouristRefundAmount" ||
      key === "box2TouristRefundVat" ||
      key.startsWith("box7")
    ) {
      if (key === "box2TouristRefundAmount") continue;
      out.push({
        ...base,
        rowCategory: "manual_adjustment",
        vat201Box: key,
        adjustmentAmount: value / 100,
        auditReason: `${PULL_AUDIT_NOTE}: ${c.sourceType}`,
      });
    }
  }
  if (c.sourceType === "partial_exemption") {
    for (const key of ["box9ExpensesVat", "box10ReverseChargeVat"]) {
      const v = c.boxes[key] ?? 0;
      if (v)
        out.push({
          ...base,
          rowCategory: "manual_adjustment",
          vat201Box: key,
          adjustmentAmount: v / 100,
          auditReason: `${PULL_AUDIT_NOTE}: partial-exemption apportionment`,
        });
    }
    return out.filter((r) => r.rowCategory === "manual_adjustment");
  }
  return out;
}

/**
 * Populates a workpaper from the client's actual books for its period through the VAT engine —
 * invoices, credit/debit notes, bills, receipts, bad-debt relief and journal adjustments. Rows
 * land as drafts for review; documents already pulled are skipped, so the action is repeatable.
 * A standard-rated invoice without a place-of-supply emirate is a 422 listing the invoices.
 */
export async function pullVatWorkpaperRowsFromBooks(workpaperId: string, actorUserId: string) {
  return withEditableWorkpaper(workpaperId, async (tx, workpaper) => {
    const periodStart = parseDate(workpaper.periodStart);
    const periodEnd = parseDate(workpaper.periodEnd);
    if (!periodStart || !periodEnd) {
      throw new ValidationError("VAT workpaper has no period to pull documents for");
    }

    const existing = await tx
      .select({ sourceDocumentId: vatWorkpaperRows.sourceDocumentId })
      .from(vatWorkpaperRows)
      .where(eq(vatWorkpaperRows.workpaperId, workpaperId));
    const existingSourceIds = new Set<string>(
      existing
        .map((row: { sourceDocumentId: string | null }) => row.sourceDocumentId)
        .filter((id: string | null): id is string => !!id)
    );

    const computation = await computeVat201(
      {
        companyId: workpaper.companyId,
        from: isoDay(periodStart),
        to: isoDay(periodEnd),
        includeGroup: false,
      },
      tx
    );
    const rows: VatWorkpaperRowInput[] = [];
    for (const c of computation.contributions) {
      if (existingSourceIds.has(c.sourceId)) continue;
      rows.push(
        ...rowsFromContribution(c as unknown as Parameters<typeof rowsFromContribution>[0])
      );
    }

    const created = await insertVatWorkpaperRows(tx, workpaper, actorUserId, rows, {
      engineGenerated: true,
    });
    return { created: created.length, skippedExisting: existingSourceIds.size };
  });
}

/**
 * Bulk status transition for workpaper rows — the review queue's
 * "approve all drafts" action. One UPDATE, one recalculation.
 */
export async function bulkUpdateVatWorkpaperRowStatus(
  workpaperId: string,
  actorUserId: string,
  input: { to: "approved" | "excluded"; rowIds?: string[] }
): Promise<{ updated: number }> {
  return withEditableWorkpaper(workpaperId, async (tx) => {
    const conditions = [
      eq(vatWorkpaperRows.workpaperId, workpaperId),
      eq(vatWorkpaperRows.status, "draft"),
    ];
    if (input.rowIds && input.rowIds.length > 0) {
      conditions.push(inArray(vatWorkpaperRows.id, input.rowIds));
    }

    const updated = await tx
      .update(vatWorkpaperRows)
      .set({
        status: input.to,
        reviewedBy: actorUserId,
        reviewedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(and(...conditions))
      .returning({ id: vatWorkpaperRows.id });

    if (updated.length > 0) await refreshWorkpaperTotals(tx, workpaperId);
    return { updated: updated.length };
  });
}

// ─── Workpaper state machine (R15-02) ───────────────────────────────────

export const VAT_WORKPAPER_STATUSES = ["draft", "prepared", "reviewed", "filed", "locked"] as const;
export type VatWorkpaperStatus = (typeof VAT_WORKPAPER_STATUSES)[number];

/**
 *   draft -> prepared -> reviewed -> filed -> locked
 *   prepared -> draft (rework); reviewed -> prepared (send back)
 * Preparer and reviewer must be different people; filing needs a review and a generated return.
 */
export const vatWorkpaperMachine = defineMachine<VatWorkpaperStatus>({
  states: VAT_WORKPAPER_STATUSES,
  transitions: {
    draft: ["prepared"],
    prepared: ["draft", "reviewed"],
    reviewed: ["prepared", "filed"],
    filed: ["locked"],
  },
});

const LEGACY_STATUS: Record<string, VatWorkpaperStatus> = {
  in_review: "prepared",
  ready: "prepared",
  generated: "reviewed",
};

export function normalizeWorkpaperStatus(status: string): VatWorkpaperStatus {
  return (LEGACY_STATUS[status] ?? status) as VatWorkpaperStatus;
}

export async function updateVatWorkpaperStatus(
  workpaperId: string,
  requested: string,
  actorUserId: string,
  data: {
    notes?: string | null;
    reason?: string | null;
    /**
     * T-134: required so no caller can skip it. Called under the row lock with the real from/to,
     * before any other refusal; pass an explicit no-op only where another check already gates it.
     */
    authorize: (from: VatWorkpaperStatus, to: VatWorkpaperStatus) => Promise<void>;
  },
  req?: Request
) {
  return withLockedWorkpaper(workpaperId, async (tx, workpaper) => {
    const from = normalizeWorkpaperStatus(workpaper.status);
    const to = normalizeWorkpaperStatus(requested);
    if (from === to) return workpaper;
    await data.authorize(from, to);
    if (!vatWorkpaperMachine.can(from, to)) {
      throw new DomainError(
        "INVALID_TRANSITION",
        409,
        { from, to, allowed: vatWorkpaperMachine.transitions[from] ?? [] },
        `A VAT workpaper cannot move from ${from} to ${to}`
      );
    }
    // T-557: review sign-off (prepared -> reviewed), send-back (reviewed -> prepared), filing and
    // locking write only vat_workpapers columns and an audit row (no journal, no figures), so they
    // must work after the quarter is closed. The maker moves (draft <-> prepared), which reopen
    // the workpaper for row edits, stay refused in a locked period.
    const signOffMove =
      to === "reviewed" || to === "filed" || to === "locked" || from === "reviewed";
    if (!signOffMove) await assertPeriodNotLocked(workpaper.companyId, workpaper.periodEnd, tx);

    const now = new Date();
    const patch: Record<string, unknown> = { updatedAt: now };
    if (data.notes !== undefined) patch.notes = data.notes;
    if (to === "prepared" && from === "draft") {
      patch.preparedBy = actorUserId;
      patch.preparedAt = now;
    }
    if (to === "reviewed") {
      const preparer = workpaper.preparedBy ?? workpaper.createdBy;
      assertDifferentActor(preparer, actorUserId);
      const drafts = await tx
        .select({ id: vatWorkpaperRows.id })
        .from(vatWorkpaperRows)
        .where(
          and(eq(vatWorkpaperRows.workpaperId, workpaperId), eq(vatWorkpaperRows.status, "draft"))
        );
      if (drafts.length > 0) {
        throw new DomainError(
          "DRAFT_ROWS_PENDING",
          409,
          { draftRows: drafts.length },
          "Approve or exclude every draft row before the review is signed off"
        );
      }
      patch.reviewerUserId = actorUserId;
      patch.reviewedBy = actorUserId;
      patch.reviewedAt = now;
    }
    if (to === "prepared" && from === "reviewed") {
      patch.reviewedBy = null;
      patch.reviewedAt = null;
    }
    if (to === "filed") {
      if (!workpaper.reviewedBy) {
        throw new DomainError(
          "REVIEW_REQUIRED",
          409,
          undefined,
          "The workpaper must be reviewed before filing"
        );
      }
      if (!workpaper.generatedVatReturnId) {
        throw new DomainError(
          "RETURN_NOT_GENERATED",
          409,
          undefined,
          "Generate the VAT return from the reviewed workpaper before marking it filed"
        );
      }
      patch.filedBy = actorUserId;
      patch.filedAt = now;
    }
    if (to === "locked") {
      patch.lockedBy = actorUserId;
      patch.lockedAt = now;
    }

    const updated = await transitionRow<VatWorkpaper>(
      tx,
      vatWorkpapers,
      workpaperId,
      workpaper.status,
      to,
      patch
    );
    if (!updated) {
      throw new DomainError(
        "VAT_WORKPAPER_STATUS_CHANGED",
        409,
        undefined,
        "The workpaper changed; reload and retry"
      );
    }
    await recordAudit({
      userId: actorUserId,
      companyId: workpaper.companyId,
      action: `vat_workpaper.status.${to}`,
      entityType: "vat_workpaper",
      entityId: workpaperId,
      before: { status: workpaper.status },
      after: { status: to, reason: data.reason ?? null },
      req,
      tx,
    });
    return updated;
  });
}

/**
 * T-090: a generated return takes every box from computeVat201 for the workpaper's period, with
 * the same filing scope and columns as `generateVatReturn` (including Box 8/11 adjustment columns
 * and Boxes 12/13/14 moved together). The workpaper's own sums stay a reconciliation view (kept
 * in `totalsSnapshot`, compared in the UI); they never feed vat_returns. Chosen over refusing
 * generation while `box14Difference != 0`: a difference is the normal reason a workpaper exists,
 * and a refusal would leave the preparer unable to produce the return the engine says is due.
 */
function assertWorkpaperReadyForReturn(workpaper: VatWorkpaper) {
  const status = normalizeWorkpaperStatus(workpaper.status);
  if (status !== "prepared" && status !== "reviewed") {
    throw new DomainError(
      "INVALID_TRANSITION",
      409,
      { status: workpaper.status },
      "Generate the return from a prepared or reviewed workpaper"
    );
  }
}

export async function generateVatReturnFromWorkpaper(
  workpaperId: string,
  actorUserId: string,
  /** T-760: in-transaction recheck after the FOR UPDATE reload (firm route: link tax.submit). */
  authorize?: (tx: LedgerTx) => Promise<void>
) {
  const { companyId } = await getWorkpaperOrThrow(workpaperId);
  return withLedgerTx(async (tx) => {
    await lockVatGroupMembership(tx, companyId);
    // Cheap refusals first, as generateVatReturn does: status, editable linked return, then the
    // period (TRN, alignment with the company's stagger, period ended) before any scope lock.
    const pre = await getWorkpaperOrThrow(workpaperId, tx);
    assertWorkpaperReadyForReturn(pre);
    const [linkedBefore] = pre.generatedVatReturnId
      ? await tx
          .select()
          .from(vatReturns)
          .where(
            and(eq(vatReturns.id, pre.generatedVatReturnId), eq(vatReturns.companyId, companyId))
          )
      : [];
    assertReturnIsEditable(linkedBefore);
    const period = await validateReturnPeriod(
      {
        companyId,
        periodStart: isoDay(parseDate(pre.periodStart) as Date),
        periodEnd: isoDay(parseDate(pre.periodEnd) as Date),
      },
      tx
    );
    // Same lock order as generateVatReturn: every VAT lock, sorted, before any period policy lock.
    const scope = await lockVatReturnScope(tx, companyId, linkedBefore);
    assertVerifiedVatGroup(scope);
    const group = await authorizeVatFilingGroup(tx, scope, actorUserId);
    // T-556: no period-lock check here; the return is a tax-filing record and posts no journal
    // (the ledger kernel still refuses postings into a locked period). Row edits stay locked.
    const current = await getWorkpaperOrThrow(workpaperId, tx, true);
    if (authorize) await authorize(tx);
    assertWorkpaperReadyForReturn(current);
    // Row edits hold the same parent lock, so generation sees the committed row set.
    // All rows, like getVatWorkpaperDetail / refreshWorkpaperTotals: the totals skip non-approved
    // rows themselves, and the T-2012 pairing needs to see an excluded import.
    const rows = await tx
      .select()
      .from(vatWorkpaperRows)
      .where(eq(vatWorkpaperRows.workpaperId, workpaperId));
    const totals = calculateVatWorkpaperTotals(rows);
    if (current.generatedVatReturnId) {
      const [linked] = await tx
        .select()
        .from(vatReturns)
        .where(
          and(eq(vatReturns.id, current.generatedVatReturnId), eq(vatReturns.companyId, companyId))
        );
      assertReturnIsEditable(linked);
      if (!linked) throw new DomainError("VAT_RETURN_NOT_FOUND", 404);
    }
    const { from, to } = period;
    const existing = await findReturnForPeriod(
      tx,
      companyId,
      from,
      to,
      current.generatedVatReturnId
    );
    assertReturnIsEditable(existing);
    if (existing) {
      throw new DomainError(
        "VAT_RETURN_EXISTS",
        409,
        { vatReturnId: existing.id, status: existing.status },
        "A VAT return for this period is already being prepared."
      );
    }

    // Engine refusals (DomainError 422: missing emirate, no rate...) abort the transaction here,
    // before any vat_returns row is written, so a return is never stored with null boxes.
    const computation = await computeVat201({ companyId, from, to }, tx, group);
    const vatReturnPayload = {
      companyId,
      periodStart: new Date(`${from}T00:00:00.000Z`),
      periodEnd: new Date(`${to}T23:59:59.999Z`),
      dueDate: new Date(`${period.dueDate}T00:00:00.000Z`),
      status: "pending_review",
      vatStagger: computation.company.frequency,
      ...vatReturnColumns(computation.boxes),
      reconciliationSnapshot: reconciliationSnapshot(computation),
      engineVersion: computation.engineVersion,
      vatGroupId: computation.group?.groupId ?? null,
      partialExemptionRatio: computation.company.exemptSupplyRatio,
      notes: "Generated from NRA VAT Submission Workspace. No FTA submission was performed.",
      createdBy: actorUserId,
      updatedAt: new Date(),
    };

    const [vatReturn] = current.generatedVatReturnId
      ? await tx
          .update(vatReturns)
          .set({
            ...vatReturnPayload,
            readyAt: null,
            readyBy: null,
            reconciliationOverrideReason: null,
            reconciliationOverrideBy: null,
            reconciliationOverrideAt: null,
          })
          .where(eq(vatReturns.id, current.generatedVatReturnId))
          .returning()
      : await tx.insert(vatReturns).values(vatReturnPayload).returning();

    const [updatedWorkpaper] = await tx
      .update(vatWorkpapers)
      .set({
        returnGeneratedAt: new Date(),
        generatedVatReturnId: vatReturn.id,
        totalsSnapshot: totals,
        updatedAt: new Date(),
      })
      .where(eq(vatWorkpapers.id, workpaperId))
      .returning();

    return { workpaper: updatedWorkpaper, vatReturn, totals };
  });
}
