/**
 * Phase 2: Receipt Autopilot — End-to-end pipeline
 *
 * Orchestrates the full receipt flow:
 *   1. Classify the OCR result with the internal classifier (OpenAI fallback below threshold).
 *   2. Resolve the suggested expense + payment accounts from the company COA.
 *   3. Persist a transaction_classifications row capturing the suggestion.
 *   4. If the company has autopilot enabled, the rule has accepted ≥ 5 times,
 *      and confidence ≥ 0.9 — auto-post a balanced journal entry and mark the
 *      receipt `auto_posted = true`.
 *   5. Otherwise queue the receipt for human review.
 *
 * The classification stage always runs OpenAI fallback when the internal
 * pipeline fails or returns confidence < threshold. If OpenAI itself errors out
 * we still record the best internal result so the receipt is never lost.
 */

import { validIsoDateOrToday } from "@shared/accounting-date";
import { journalMemo } from "@shared/journal-memo";
import type OpenAI from "openai";
import { createOpenAI, resolveOpenAiChatKey } from "./ai/openai-client";
import { createMeteredOpenAI } from "./ai/usage-meter";
import { loadCompanyRedactNames } from "./ai/redact-names";
import { rememberVendorAccount } from "./vendor-memory.service";
import { storage } from "../storage";
import { pool } from "../db";
import { DomainError } from "../errors";
import { bankCurrencyOf } from "./fx/bank-currency";
import { baseCurrencyOf } from "../ledger/currency";
import { getEnv } from "../config/env";
import { isFeatureDisabled } from "../config/pilot-exclusions";
import { createLogger } from "../config/logger";
import { assertPeriodNotLocked } from "./period-lock.service";
import { planReceiptJournal } from "./receipt-posting.service";
import { saveReceiptVatTreatment } from "../tax/vat-recovery";
import { withLedgerTx } from "../ledger";
import { and, eq } from "drizzle-orm";
import { receipts } from "../../shared/schema";
import { recordAudit } from "./audit.service";
import {
  classifyReceipt,
  type ClassificationResult,
  type StandardCategory,
} from "./receipt-classifier.service";
import {
  getModel,
  getClassifierConfig,
  invalidateModel,
  applyAccuracyFailsafe,
} from "./training-data.service";
import type { ValidationIssue } from "../../shared/receipt-confidence";
import type { Account } from "../../shared/schema";
import { DEFAULT_CLASSIFIER_CONFIG } from "../../shared/schema";
import { evaluateAutoPostGate } from "./classification-feedback.util";
import { errorMessage } from "../errors";
import { validateUaeTrn } from "../../shared/receipt-ocr-parser";
import { vatWithoutTrnMessage } from "../../shared/receipt-amounts";
import { isOwnTrn } from "../../shared/bill-capture";

const log = createLogger("receipt-autopilot");

// =============================================
// Public types
// =============================================

export interface OcrReceipt {
  merchant: string;
  amount: number; // subtotal (net)
  vatAmount: number;
  total: number;
  currency: string;
  date: string; // YYYY-MM-DD
  category?: string;
  lineItems?: Array<{ description?: string }>;
  rawText?: string | null;
  imagePath?: string | null;
  imageData?: string | null;
  /** Supplier TRN (validated) when the document carried one. */
  supplierTrn?: string | null;
  /** Model-reported extraction confidence (missing => 0). */
  extractionConfidence?: number;
  /** True when extraction was not high-confidence/clean: never auto-post, always review. */
  needsReview?: boolean;
  /** Why extraction needs a person (VAT_DERIVED, AMOUNT_MISMATCH); not persisted on the receipt row. */
  reviewIssues?: ValidationIssue[];
  /** True file facts captured by the upload guard. */
  contentSha256?: string | null;
  fileMime?: string | null;
  fileSize?: number | null;
  /** T-302: reuse the company's existing receipt for contentSha256 instead of creating another. */
  reuseExistingByContentSha256?: boolean;
}

export interface AutopilotResult {
  /** The created (or updated) receipts.id */
  receiptId: string;
  classification: ClassificationResult;
  /** Set when the autopilot auto-posted a journal entry. */
  journalEntryId: string | null;
  /** True when the receipt was auto-posted by the pipeline (no user review needed). */
  autoPosted: boolean;
  /** True when the receipt is queued for human review (the default for low-confidence items). */
  queuedForReview: boolean;
  /** The transaction_classifications.id we recorded for ML feedback. */
  classificationId: string;
  /** Why the receipt was queued although everything else allowed auto-post (shown to the reviewer). */
  reviewNote?: { code: string; message: string };
  /** T-302: a receipt for this content already existed; nothing was created or posted (classificationId is empty). */
  alreadyExisted?: boolean;
}

// =============================================
// OpenAI client
// =============================================

// T-434: names are looked up once per company for a run (a batch of receipts), not once per
// receipt. Short TTL so a new customer or vendor is picked up by the next run; a failed lookup is
// never cached (the next receipt retries, and the failed one is refused, fail closed).
const NAME_CACHE_TTL_MS = 60_000;
const NAME_CACHE_MAX = 500;
const nameCache = new Map<string, { at: number; names: Promise<string[]> }>();
function cachedRedactNames(companyId: string | null): Promise<string[]> {
  if (!companyId) return loadCompanyRedactNames(companyId); // refuses (fail closed)
  const hit = nameCache.get(companyId);
  if (hit) {
    if (Date.now() - hit.at < NAME_CACHE_TTL_MS) return hit.names;
    nameCache.delete(companyId); // expired
  }
  if (nameCache.size >= NAME_CACHE_MAX) {
    const oldest = nameCache.keys().next().value; // Map keeps insertion order
    if (oldest !== undefined) nameCache.delete(oldest);
  }
  const names = loadCompanyRedactNames(companyId);
  nameCache.set(companyId, { at: Date.now(), names });
  names.catch(() => {
    if (nameCache.get(companyId)?.names === names) nameCache.delete(companyId);
  });
  return names;
}
export function __redactNameCacheSizeForTests(): number {
  return nameCache.size;
}
export function __clearRedactNameCacheForTests(): void {
  nameCache.clear();
}

let _openai: OpenAI | null | undefined;
function getOpenAI(companyId?: string | null): OpenAI | null {
  if (_openai === undefined) {
    const key = resolveOpenAiChatKey(getEnv());
    _openai = key ? createOpenAI(key) : null;
  }
  if (!_openai) return null;
  // Every classification call is quota-checked and recorded in ai_usage_events (R05-26).
  return createMeteredOpenAI(_openai, {
    companyId,
    task: "categorize",
    resolveRedactNames: cachedRedactNames,
  }) as unknown as OpenAI;
}

// Test-only seam — lets unit tests inject a fake OpenAI client without
// reaching into module state.
export function __setOpenAIForTests(client: OpenAI | null): void {
  _openai = client;
}

// =============================================
// Public entry points
// =============================================

/**
 * Classify a single OCR-extracted receipt without touching the receipts table.
 * Used by /api/ai/categorize and the OCR route to surface a suggestion.
 *
 * `prefetched` is an optional escape hatch for callers (e.g. batch loops) that
 * already have the company config + accounts in hand and want to avoid the
 * per-call DB round trips. Pass it whenever you're calling this in a hot loop.
 */
export async function classifyOcrReceipt(
  companyId: string,
  ocr: Pick<OcrReceipt, "merchant" | "amount" | "lineItems"> & { supplierTrn?: string | null },
  prefetched?: {
    config?: { accuracyThreshold: number; mode: "hybrid" | "openai_only" };
    accounts?: Account[];
  }
): Promise<ClassificationResult> {
  const config = prefetched?.config ?? (await getClassifierConfig(companyId));
  const model = await getModel(companyId);

  const accounts = prefetched?.accounts ?? (await storage.getAccountsByCompanyId(companyId));
  const expenseAccountNames = accounts
    .filter((a) => a.type === "expense" && a.isActive && !a.isArchived)
    .map((a) => a.nameEn);

  return classifyReceipt({
    merchant: ocr.merchant,
    amount: ocr.amount,
    lineItems: (ocr.lineItems || []).map((li) => li?.description || "").filter(Boolean),
    model,
    options: { threshold: config.accuracyThreshold, mode: config.mode },
    openai: getOpenAI(companyId),
    expenseAccountNames,
    supplierTrn: ocr.supplierTrn ?? null,
  });
}

/**
 * The full receipt-autopilot pipeline. Creates a `receipts` row and either
 * auto-posts a balanced journal entry or queues the row for user review.
 *
 * `uploadedBy` is the user the receipt is attributed to (also used as
 * created_by/posted_by on any auto-generated journal entry).
 */
export async function runAutopilot(
  companyId: string,
  uploadedBy: string,
  ocr: OcrReceipt
): Promise<AutopilotResult> {
  const config = await getClassifierConfig(companyId);
  const accounts = await storage.getAccountsByCompanyId(companyId);
  const expenseAccounts = accounts.filter(
    (a) => a.type === "expense" && a.isActive && !a.isArchived
  );
  const expenseAccountNames = expenseAccounts.map((a) => a.nameEn);

  // Defensive: the route already validates, but if a caller passes a non-string
  // merchant we must not crash on slice() / toLowerCase().
  const merchantSafe = typeof ocr.merchant === "string" ? ocr.merchant : "";
  const netAmount = Number(ocr.amount) || 0;
  const vatAmount = Number(ocr.vatAmount) || 0;
  const grossAmount = Number(ocr.total) > 0 ? Number(ocr.total) : netAmount + vatAmount;

  // Stage 1 — classify.
  const model = await getModel(companyId);
  const classification = await classifyReceipt({
    merchant: merchantSafe,
    amount: netAmount,
    lineItems: (ocr.lineItems || []).map((li) => li?.description || "").filter(Boolean),
    model,
    options: { threshold: config.accuracyThreshold, mode: config.mode },
    openai: getOpenAI(companyId),
    expenseAccountNames,
    supplierTrn: ocr.supplierTrn ?? null,
  });

  // Stage 2 — resolve account ids.
  // A rule's accountId may point to an account that has since been archived /
  // deactivated. Validate it against the live expense accounts before using it,
  // otherwise the auto-post would create a JE against a hidden account. If the
  // rule's account is no longer eligible, fall back to category-based pick so
  // the receipt can still be classified (and queued for review when picking
  // also fails).
  const ruleAccountStillActive =
    classification.accountId && expenseAccounts.some((a) => a.id === classification.accountId);
  const expenseAccountId = ruleAccountStillActive
    ? classification.accountId
    : pickExpenseAccountForCategory(expenseAccounts, classification.category);
  const paymentAccountId = pickPaymentAccount(accounts, await foreignBankGlIds(companyId));

  // Stage 3 — create the receipt row (always — never lose data).
  const receiptValues = {
    companyId,
    merchant: merchantSafe.slice(0, 200),
    date: new Date(validIsoDateOrToday(ocr.date)),
    amount: netAmount,
    vatAmount,
    currency: ocr.currency || "AED",
    category: classification.category,
    accountId: expenseAccountId,
    paymentAccountId,
    rawText: ocr.rawText ?? null,
    imageData: ocr.imageData ?? null,
    imagePath: ocr.imagePath ?? null,
    supplierTrn: ocr.supplierTrn ?? null,
    contentSha256: ocr.contentSha256 ?? null,
    fileMime: ocr.fileMime ?? null,
    fileSize: ocr.fileSize ?? null,
    uploadedBy,
    posted: false,
    autoPosted: false,
    classifierMethod: classification.method,
  };
  let receipt: { id: string };
  if (ocr.reuseExistingByContentSha256 && ocr.contentSha256) {
    // T-302: email intake may run twice for one attachment (claim lease expired mid-run). Create
    // under the per-(company, hash) lock; the loser links the winner's receipt and stops, so it
    // neither duplicates the receipt nor posts a second journal entry.
    const once = await storage.createReceiptOnceByContentSha256({
      ...receiptValues,
      contentSha256: ocr.contentSha256,
    });
    if (!once.created) {
      return {
        receiptId: once.receiptId,
        classification,
        journalEntryId: null,
        autoPosted: false,
        queuedForReview: false,
        classificationId: "",
        alreadyExisted: true,
      };
    }
    receipt = { id: once.receiptId };
  } else {
    receipt = await storage.createReceipt(receiptValues);
  }

  // Stage 4 — log the classification for ML feedback.
  const classificationRow = await storage.createTransactionClassification({
    companyId,
    description: merchantSafe,
    merchant: merchantSafe,
    amount: grossAmount,
    suggestedAccountId: expenseAccountId ?? null,
    suggestedCategory: classification.category,
    aiConfidence: classification.confidence,
    aiReason: classification.reason,
    classifierMethod: classification.method,
  });

  // Stage 5 — decide whether to auto-post.
  const matchedRule = classification.matchedRuleId
    ? model.rules.find((r) => r.id === classification.matchedRuleId)
    : null;
  const ruleAcceptedEnough = matchedRule ? matchedRule.timesAccepted >= 5 : false;
  // Auto-post requires a positive net amount. Posting a zero/negative entry
  // would either throw at assertBalanced (negative case) or create a
  // meaningless balanced-zero entry (zero case) — both are surprising and
  // belong in the manual-review queue.
  // Also require AED: the journal entry uses the OCR amounts directly with no
  // FX conversion. A USD/EUR receipt would post foreign-currency numbers as if
  // they were AED, which is a real correctness bug the user can't easily spot.
  // Foreign-currency receipts go to manual review until the autopilot grows
  // an FX path.
  const isAed = (ocr.currency || "AED").toUpperCase() === "AED";
  // Per-company auto-post gate; fall back to the default for configs stored
  // before the field existed (getClassifierConfig normalizes, but stay safe).
  const autopostThreshold =
    typeof config.autopostThreshold === "number"
      ? config.autopostThreshold
      : DEFAULT_CLASSIFIER_CONFIG.autopostThreshold;
  // Input VAT needs a tax invoice, which carries the supplier's TRN. A VAT figure with no valid
  // TRN may have been computed by the model rather than printed (an unregistered supplier's
  // total), so it is never booked unattended. VAT-free receipts are unaffected. Callers that skip
  // normalizeOcrJson (POST /api/ai/autopilot/process) are covered too.
  // The company's own TRN (printed as the buyer on a B2B invoice) is not the supplier's.
  const company = await storage.getCompany(companyId);
  const vatWithoutTrn = vatNeedsSupplierTrn(
    vatAmount,
    ocr.supplierTrn ?? null,
    company?.trnVatNumber ?? null
  );
  const shouldAutoPost =
    config.autopilotEnabled &&
    !vatWithoutTrn &&
    classification.confidence >= autopostThreshold &&
    ruleAcceptedEnough &&
    !!expenseAccountId &&
    !!paymentAccountId &&
    netAmount > 0 &&
    isAed &&
    baseCurrencyOf(company) === "AED" &&
    !ocr.needsReview;

  if (!shouldAutoPost) {
    return {
      receiptId: receipt.id,
      classification,
      journalEntryId: null,
      autoPosted: false,
      queuedForReview: true,
      classificationId: classificationRow.id,
      ...(vatWithoutTrn
        ? { reviewNote: { code: "VAT_NO_TRN", message: vatWithoutTrnMessage(vatAmount) } }
        : {}),
    };
  }

  // Auto-post the balanced journal entry. Net + VAT is split if there is a VAT
  // input account, otherwise the gross goes straight to the expense account.
  let journalEntryId: string;
  try {
    journalEntryId = await autoPostJournalEntry({
      companyId,
      receiptId: receipt.id,
      uploadedBy,
      ocr,
      expenseAccountId: expenseAccountId!,
      paymentAccountId: paymentAccountId!,
      accounts,
      classification,
    });
  } catch (err: unknown) {
    // T-596: a concurrent manual post won the receipt lock. The receipt is posted (one entry
    // only), so it is neither failed nor queued for review.
    const already = alreadyPostedEntryId(err);
    if (already !== undefined) {
      log.info({ receiptId: receipt.id }, "Auto-post skipped: receipt already posted");
      return {
        receiptId: receipt.id,
        classification,
        journalEntryId: already,
        autoPosted: false,
        queuedForReview: false,
        classificationId: classificationRow.id,
      };
    }
    log.error(
      { err: errorMessage(err) || err, receiptId: receipt.id },
      "Auto-post failed before JE creation — leaving receipt for manual review"
    );
    return {
      receiptId: receipt.id,
      classification,
      journalEntryId: null,
      autoPosted: false,
      queuedForReview: true,
      classificationId: classificationRow.id,
    };
  }

  // Audit trail: AI changed posted ledger state without a human in the loop.
  // The log row carries the evidence a reviewer needs to judge the call.
  await recordAudit({
    userId: uploadedBy,
    companyId,
    action: "ai_autopost_receipt",
    entityType: "journal_entry",
    entityId: journalEntryId,
    extra: {
      receiptId: receipt.id,
      classificationId: classificationRow.id,
      confidence: classification.confidence,
      autopostThreshold,
      method: classification.method,
      reason: classification.reason,
      merchant: merchantSafe,
      amount: grossAmount,
    },
  });

  // The JE is now committed. Receipt-link update and rule-counter bump are
  // best-effort — failing them does NOT mean the JE rolled back. Returning
  // autoPosted: false here would diverge from DB reality (the JE exists), so
  // we always report autoPosted: true once the JE id is in hand and log any
  // post-JE failures for repair.
  try {
    await storage.updateReceipt(receipt.id, companyId, {
      posted: true,
      autoPosted: true,
      journalEntryId,
      paymentAccountId,
    });
  } catch (err: unknown) {
    log.error(
      { err: errorMessage(err) || err, receiptId: receipt.id, journalEntryId },
      "Auto-post: JE created but receipt link update failed — manual repair needed"
    );
  }

  if (classification.matchedRuleId) {
    try {
      // Scope the UPDATE by company_id as well — the matchedRuleId came from
      // the in-memory model loaded for this companyId, so the WHERE is a
      // defense-in-depth guard against any future caller passing through an
      // attacker-controlled rule id.
      await pool.query(
        `UPDATE ai_company_rules SET times_applied = times_applied + 1, updated_at = now() WHERE id = $1 AND company_id = $2`,
        [classification.matchedRuleId, companyId]
      );
    } catch (err: unknown) {
      log.warn(
        { err: errorMessage(err) || err, ruleId: classification.matchedRuleId },
        "Auto-post: rule times_applied bump failed — non-fatal"
      );
    }
  }

  return {
    receiptId: receipt.id,
    classification,
    journalEntryId,
    autoPosted: true,
    queuedForReview: false,
    classificationId: classificationRow.id,
  };
}

/**
 * Record user feedback on an autopilot suggestion. Updates the classification
 * row, invalidates the cached model, and applies the accuracy failsafe.
 */
export async function recordClassificationFeedback(
  companyId: string,
  classificationId: string,
  wasAccepted: boolean,
  userSelectedAccountId?: string | null,
  supplierTrn?: string | null
): Promise<void> {
  await storage.updateTransactionClassification(classificationId, companyId, {
    wasAccepted,
    userSelectedAccountId: userSelectedAccountId ?? undefined,
  });
  // Vendor-to-account memory keyed by supplier TRN (R05-24).
  if (wasAccepted && supplierTrn && userSelectedAccountId) {
    await rememberVendorAccount(companyId, supplierTrn, userSelectedAccountId);
  }
  invalidateModel(companyId);
  await applyAccuracyFailsafe(companyId);
}

// =============================================
// Manual-upload auto-post
// =============================================

/**
 * True when a receipt carries VAT but has no usable supplier TRN (empty, invalid, or the
 * company's own TRN). Such a VAT figure is never booked unattended. Shared by the autopilot and
 * the manual-upload auto-post so both queue the same receipts.
 */
export function vatNeedsSupplierTrn(
  vat: number,
  supplierTrn: string | null | undefined,
  companyTrn: string | null | undefined
): boolean {
  if (!(vat > 0)) return false;
  const usable = validateUaeTrn(supplierTrn ?? null).valid && !isOwnTrn(supplierTrn, companyTrn);
  return !usable;
}

export interface ManualReceiptForAutoPost {
  id: string;
  merchant: string | null;
  /** Net pre-VAT amount as stored on the receipt. */
  amount: number | string | null;
  vatAmount: number | string | null;
  currency: string | null;
  /** Stored receipts may have no date; null falls back to the epoch as before. */
  date: Date | string | null;
  /** Supplier TRN stored on the receipt; required for an input-VAT claim to auto-post. */
  supplierTrn?: string | null;
}

export interface ManualAutoPostResult {
  autoPosted: boolean;
  journalEntryId: string | null;
  /** Machine-readable reason: posted, eligible, or why it was skipped. */
  reason: string;
}

/**
 * Auto-post an already-saved, human-reviewed manual receipt. The receipt row
 * already exists with the user's reviewed data; this only decides whether to
 * post and, if eligible, creates the balanced journal entry and links it back.
 * Safe by default: returns early unless the company explicitly enabled autopilot.
 */
export async function autoPostManualReceipt(args: {
  companyId: string;
  uploadedBy: string;
  receipt: ManualReceiptForAutoPost;
  userKeptSuggestion: boolean;
}): Promise<ManualAutoPostResult> {
  const { companyId, uploadedBy, receipt, userKeptSuggestion } = args;
  const skip = (reason: string): ManualAutoPostResult => ({
    autoPosted: false,
    journalEntryId: null,
    reason,
  });

  // T-320: the classifier (OpenAI fallback) and the auto-post are AI features; a deployment that
  // excludes them (DISABLED_FEATURES) saves the receipt and posts nothing.
  if (isFeatureDisabled("aiAssistant")) return skip("feature_disabled");

  const config = await getClassifierConfig(companyId);
  const net = Number(receipt.amount) || 0;
  const vat = Number(receipt.vatAmount) || 0;
  const currency = (receipt.currency || "AED").toUpperCase();

  // Cheap guards first. Most companies have autopilot off, so avoid the
  // classification round-trip when the save is obviously ineligible.
  if (!config.autopilotEnabled) return skip("autopilot_disabled");
  if (!userKeptSuggestion) return skip("user_overrode_category");
  if (!(net > 0)) return skip("non_positive_amount");
  const company = await storage.getCompany(companyId);
  if (currency !== "AED" || baseCurrencyOf(company) !== "AED") return skip("non_aed");
  if (vatNeedsSupplierTrn(vat, receipt.supplierTrn, company?.trnVatNumber ?? null))
    return skip("vat_without_trn");

  const accounts = await storage.getAccountsByCompanyId(companyId);
  const expenseAccounts = accounts.filter(
    (a) => a.type === "expense" && a.isActive && !a.isArchived
  );

  // Re-classify server-side so the auto-post decision is authoritative and
  // never depends on client-supplied confidence or method data.
  const model = await getModel(companyId);
  const classification = await classifyReceipt({
    merchant: typeof receipt.merchant === "string" ? receipt.merchant : "",
    amount: net,
    lineItems: [],
    model,
    options: { threshold: config.accuracyThreshold, mode: config.mode },
    openai: getOpenAI(companyId),
    expenseAccountNames: expenseAccounts.map((a) => a.nameEn),
  });

  const autopostThreshold =
    typeof config.autopostThreshold === "number"
      ? config.autopostThreshold
      : DEFAULT_CLASSIFIER_CONFIG.autopostThreshold;
  const matchedRule = classification.matchedRuleId
    ? model.rules.find((r) => r.id === classification.matchedRuleId)
    : null;

  const ruleAccountStillActive =
    classification.accountId && expenseAccounts.some((a) => a.id === classification.accountId);
  const expenseAccountId = ruleAccountStillActive
    ? classification.accountId
    : pickExpenseAccountForCategory(expenseAccounts, classification.category);
  const paymentAccountId = pickPaymentAccount(accounts, await foreignBankGlIds(companyId));

  const gate = evaluateAutoPostGate({
    autopilotEnabled: config.autopilotEnabled,
    userKeptSuggestion,
    confidence: classification.confidence,
    autopostThreshold,
    ruleTimesAccepted: matchedRule ? matchedRule.timesAccepted : null,
    hasExpenseAccount: !!expenseAccountId,
    hasPaymentAccount: !!paymentAccountId,
    netAmount: net,
    currency,
  });
  if (!gate.ok) return skip(gate.reason);

  const ocr: OcrReceipt = {
    merchant: typeof receipt.merchant === "string" ? receipt.merchant : "",
    amount: net,
    vatAmount: vat,
    total: net + vat,
    currency: "AED",
    date:
      typeof receipt.date === "string"
        ? receipt.date
        : new Date(receipt.date ?? 0).toISOString().split("T")[0],
    category: classification.category,
  };

  let journalEntryId: string;
  try {
    journalEntryId = await autoPostJournalEntry({
      companyId,
      receiptId: receipt.id,
      uploadedBy,
      ocr,
      expenseAccountId: expenseAccountId!,
      paymentAccountId: paymentAccountId!,
      accounts,
      classification,
    });
  } catch (err: unknown) {
    if (alreadyPostedEntryId(err) !== undefined) return skip("already_posted");
    log.error(
      { err: errorMessage(err) || err, receiptId: receipt.id },
      "Manual auto-post failed before JE creation - leaving receipt for manual review"
    );
    return skip("post_failed");
  }

  await recordAudit({
    userId: uploadedBy,
    companyId,
    action: "ai_autopost_receipt",
    entityType: "journal_entry",
    entityId: journalEntryId,
    extra: {
      receiptId: receipt.id,
      confidence: classification.confidence,
      autopostThreshold,
      method: classification.method,
      reason: classification.reason,
      merchant: ocr.merchant,
      amount: net + vat,
      source: "manual_upload",
    },
  });

  try {
    await storage.updateReceipt(receipt.id, companyId, {
      posted: true,
      autoPosted: true,
      journalEntryId,
      paymentAccountId,
    });
  } catch (err: unknown) {
    log.error(
      { err: errorMessage(err) || err, receiptId: receipt.id, journalEntryId },
      "Manual auto-post: JE created but receipt link update failed - manual repair needed"
    );
  }

  if (classification.matchedRuleId) {
    try {
      await pool.query(
        `UPDATE ai_company_rules SET times_applied = times_applied + 1, updated_at = now() WHERE id = $1 AND company_id = $2`,
        [classification.matchedRuleId, companyId]
      );
    } catch (err: unknown) {
      log.warn(
        { err: errorMessage(err) || err, ruleId: classification.matchedRuleId },
        "Manual auto-post: rule times_applied bump failed - non-fatal"
      );
    }
  }

  return { autoPosted: true, journalEntryId, reason: "posted" };
}

// =============================================
// Internals
// =============================================

interface AutoPostInput {
  companyId: string;
  receiptId: string;
  uploadedBy: string;
  ocr: OcrReceipt;
  expenseAccountId: string;
  paymentAccountId: string;
  accounts: Account[];
  classification: ClassificationResult;
}

/** The journal entry id (or null) when err is the RECEIPT_POSTED 409; undefined for any other error. */
function alreadyPostedEntryId(err: unknown): string | null | undefined {
  if (!(err instanceof DomainError) || err.code !== "RECEIPT_POSTED") return undefined;
  const d = err.details as { journalEntryId?: string | null } | undefined;
  return d?.journalEntryId ?? null;
}

async function autoPostJournalEntry(input: AutoPostInput): Promise<string> {
  const {
    companyId,
    receiptId,
    uploadedBy,
    ocr,
    expenseAccountId,
    paymentAccountId,
    classification,
  } = input;
  const txnDate = new Date(validIsoDateOrToday(ocr.date));
  await assertPeriodNotLocked(companyId, txnDate);
  // T-392: autopilot posts base amounts with no foreign tag, so a bank in another currency would
  // drift from its statement. The caller catches this and leaves the receipt for manual review.
  const bankCur = await bankCurrencyOf(companyId, paymentAccountId);
  if (bankCur && bankCur !== autopilotBase(await storage.getCompany(companyId))) {
    throw new DomainError(
      "PAYMENT_ACCOUNT_CURRENCY_MISMATCH",
      422,
      { accountId: paymentAccountId, bankCurrency: bankCur },
      "Use a bank account in this payment's currency or in your base currency"
    );
  }

  // T-573: plan the journal exactly as a manual post does (planReceiptJournal): a company that is
  // not VAT registered recovers nothing, blocked input VAT (entertainment, company rules) goes to
  // the expense, only the recoverable share hits Input VAT, and the treatment is saved for the
  // VAT 201 (Box 9). The total is always net + VAT from the receipt row, so it balances.
  const merchantLabel = typeof ocr.merchant === "string" ? ocr.merchant : "";
  const entry = await withLedgerTx(async (tx) => {
    // T-596: lock the receipt first (like postReceipt) so a concurrent manual post is seen, and
    // plan from the locked row rather than one read before the transaction.
    const [receipt] = await tx
      .select()
      .from(receipts)
      .where(and(eq(receipts.id, receiptId), eq(receipts.companyId, companyId)))
      .for("update");
    if (!receipt) throw new DomainError("RECEIPT_NOT_FOUND", 404);
    if (receipt.posted) {
      throw new DomainError(
        "RECEIPT_POSTED",
        409,
        { receiptId: receipt.id, journalEntryId: receipt.journalEntryId },
        "Receipt has already been posted"
      );
    }
    const plan = await planReceiptJournal(receipt, { expenseAccountId, paymentAccountId }, tx);
    // Kernel post through the same atomic receipt claim as a manual post (source "receipt",
    // sourceId = receipt id): the receipt is marked posted in the same transaction, a concurrent
    // post cannot create a second entry, and revise/reverseBySource work on autopilot receipts.
    const posted = await storage.postReceiptAtomic(
      {
        receiptId,
        companyId,
        userId: uploadedBy,
        // A split receipt (plan.expenseAccountId null) keeps its own header account.
        accountId: plan.expenseAccountId ?? receipt.accountId ?? null,
        paymentAccountId,
        exchangeRate: plan.exchangeRate,
        exchangeRateSource: plan.exchangeRateSource,
        baseCurrencyAmount: plan.baseCurrencyAmount,
        entryDate: txnDate,
        ...journalMemo("receiptAutopilot", {
          party: merchantLabel,
          method: classification.method,
          pct: (classification.confidence * 100).toFixed(0),
        }),
        lines: plan.lines,
      },
      tx
    );
    await saveReceiptVatTreatment({ receiptId, companyId, ...plan.vatTreatment }, tx);
    return posted.entry;
  });
  return entry.id;
}

// =============================================
// Account picking helpers
// =============================================

function pickExpenseAccountForCategory(
  expenseAccounts: Account[],
  category: StandardCategory
): string | null {
  if (expenseAccounts.length === 0) return null;
  const lower = category.toLowerCase();
  // Direct name match first.
  const direct = expenseAccounts.find((a) => a.nameEn.toLowerCase().includes(lower));
  if (direct) return direct.id;
  // Category-specific synonym fallbacks.
  const synonymMap: Record<StandardCategory, string[]> = {
    "Office Supplies": ["supplies", "stationery"],
    Utilities: ["utility", "utilities", "water", "electricity"],
    Travel: ["travel", "transport", "fuel"],
    Meals: ["meals", "entertainment", "food"],
    Rent: ["rent"],
    Marketing: ["marketing", "advertising", "promotion"],
    Equipment: ["equipment", "hardware"],
    "Professional Services": ["professional", "consulting", "legal"],
    Insurance: ["insurance"],
    Maintenance: ["maintenance", "repairs"],
    Communication: ["communication", "telephone", "internet"],
    Other: ["miscellaneous", "other expense", "general expense"],
  };
  const syns = synonymMap[category];
  for (const syn of syns) {
    const acc = expenseAccounts.find((a) => a.nameEn.toLowerCase().includes(syn));
    if (acc) return acc.id;
  }
  // Last resort — first generic expense account.
  const generic = expenseAccounts.find((a) => /general|other|miscellaneous/i.test(a.nameEn));
  return (generic || expenseAccounts[0])?.id ?? null;
}

function autopilotBase(company: Parameters<typeof baseCurrencyOf>[0]): string {
  return String(baseCurrencyOf(company)).toUpperCase();
}

/** GL accounts linked to a bank row whose currency is not the company base currency. */
async function foreignBankGlIds(companyId: string): Promise<Set<string>> {
  const base = autopilotBase(await storage.getCompany(companyId));
  const { rows } = await pool.query(
    `SELECT gl_account_id FROM bank_accounts
      WHERE company_id = $1 AND gl_account_id IS NOT NULL AND UPPER(currency) <> $2`,
    [companyId, base]
  );
  return new Set(rows.map((r: { gl_account_id: string }) => r.gl_account_id));
}

function pickPaymentAccount(all: Account[], skip: Set<string> = new Set()): string | null {
  // X5 (J1 D1): header accounts (with sub-accounts) never receive postings.
  const parents = new Set(all.filter((a) => !a.isArchived && a.parentId).map((a) => a.parentId));
  const accounts = all.filter((a) => !parents.has(a.id) && !skip.has(a.id));
  // Prefer cash, then bank.
  const cash = accounts.find(
    (a) => a.type === "asset" && a.isActive && !a.isArchived && /cash/i.test(a.nameEn)
  );
  if (cash) return cash.id;
  const bank = accounts.find(
    (a) => a.type === "asset" && a.isActive && !a.isArchived && /bank/i.test(a.nameEn)
  );
  if (bank) return bank.id;
  // Generic current asset fallback.
  const fallback = accounts.find(
    (a) => a.type === "asset" && a.subType === "current_asset" && a.isActive && !a.isArchived
  );
  return fallback?.id ?? null;
}

// =============================================
// Test-only exports
// =============================================
export const __test = {
  pickExpenseAccountForCategory,
  pickPaymentAccount,
};
