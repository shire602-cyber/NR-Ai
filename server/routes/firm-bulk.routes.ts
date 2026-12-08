import { createHash } from "node:crypto";
import { assertUploadSize } from "../http/upload-errors";
import { ocrTimeoutBody, withOcrDeadline } from "../http/ocr-deadline";
import { Router } from "express";
import { parsedBody } from "../http/parsed-body";
import type { Express, Request, Response } from "express";
import type Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";
import { z } from "zod";
import { authMiddleware } from "../middleware/auth";
import { firmContextOf, requireFirmAccess, requireFirmPermission } from "../middleware/rbac";
import { strictBody } from "../http/strict-body";
import {
  buildReportPack,
  buildVatQueueRow,
  resolveVatQueuePeriod,
  bulkScopeSchema,
  importJournalsAcrossClients,
  prepareJournalImport,
  resolveBulkPeriod,
  resolveBulkTargets,
  vatGroupMembership,
  createVatClosureReader,
  doubleFilingGroupOwners,
  groupCoverageForPeriod,
  representativePeriodScope,
  type RepPeriodScope,
  zBulkCompanyIds,
  zBulkPeriod,
} from "../services/firm/bulk.service";
import { assertFirmLinkAllowsWrite, listAccessibleClientIds } from "../services/firm/scope";
import type { VerifiedVatGroup } from "../ledger/vat-group-scope";
import { tagNrTableEligibility } from "../services/firm/nr-vat-group-scope";
import { nrTableEligibleSql } from "../services/firm/nr-table-eligibility";
import { firmMfaRequirement } from "../services/security/firm-company-mfa";
import { resolveBulkOcrVatAmount } from "../services/firm/bulk-ocr-vat";
import { requireFirmCompanyMfa } from "../services/security/policy";
import { asyncHandler } from "../middleware/errorHandler";
import { db } from "../db";
import { eq, and, or, inArray, count, max, gte, lt, sql } from "drizzle-orm";
import { aed, ledgerBalanceCheckByCompany, localDateSql } from "../reporting";
import { vatPeriods } from "../services/firm/workflow.service";
import { isVatRegistered } from "../../shared/vat-registration";
import { loadVatGroupForRepresentative } from "../ledger/vat-group-scope";
import { resolveNrClientVatPeriodStartMonth } from "../services/firm-clients.service";
import {
  activeVatReturnFilter,
  effectiveVatFilingStatus,
  vatFilingVersionOrder,
} from "../tax/vat-filing-filter";
import { companies, receipts, bankTransactions, vatReturns } from "../../shared/schema";
import { storage } from "../storage";
import { resolveReceiptRate } from "../services/receipt-posting.service";
import { baseCurrencyAmountOf } from "../../shared/receipt-base-amount";
import { UAE_VAT_RATE, DEFAULT_CURRENCY } from "../constants";
import { isUaeVatRateFraction } from "../../shared/vat-classification";
import { createLogger } from "../config/logger";
import {
  createOcrClients,
  formatProviderFailures,
  summarizeOcrProviderError,
} from "../services/ocr-provider-clients";
import { AppError, DomainError, errorCode, errorMessage } from "../errors";
import { ANTHROPIC_EFFORT, resolveOcrModel } from "../services/ai/model-router";
import {
  AiNotConfiguredError,
  assertAiQuota,
  publicAiError,
  recordAiUsage,
  type AiContext,
} from "../services/ai/usage-meter";
import { zPositiveFils } from "../../shared/validators/invoices";
import { createInvoiceDraft } from "./invoices.routes";
import { idempotencyKeyOf } from "../services/billing/invoice-quota";
import { todayIso } from "../ledger/normalize";
import { todayDubai } from "@shared/accounting-date";

const router = Router();

/** Effective return statuses that count as "VAT prepared" for the bulk period-close check. */
const VAT_PREPARED_STATUSES = ["pending_review", "ready", "submitted", "filed", "paid", "accepted"];

const dayStart = (iso: string) => new Date(`${iso}T00:00:00.000Z`);
const nextDay = (iso: string) => new Date(dayStart(iso).getTime() + 86_400_000);

/**
 * The effective status of the active return for exactly this period (undefined = none).
 * With `returnId` only that return's chain counts (the attributed return or its amendment),
 * so another active return of the same company and period cannot lend its status.
 */
async function returnStatusForPeriod(
  companyId: string,
  p: { from: string; to: string },
  returnId?: string
): Promise<string | undefined> {
  const [r] = await db
    .select({ status: effectiveVatFilingStatus })
    .from(vatReturns)
    .where(
      and(
        eq(vatReturns.companyId, companyId),
        gte(vatReturns.periodStart, dayStart(p.from)),
        lt(vatReturns.periodStart, nextDay(p.from)),
        gte(vatReturns.periodEnd, dayStart(p.to)),
        lt(vatReturns.periodEnd, nextDay(p.to)),
        // An open amendment must not turn the filed return into "Draft"/"amended": the
        // predecessor stands for the filing until the amendment is filed (as firm/shared.ts).
        activeVatReturnFilter,
        returnId
          ? or(eq(vatReturns.id, returnId), eq(vatReturns.amendsReturnId, returnId))
          : undefined
      )
    )
    .orderBy(...vatFilingVersionOrder)
    .limit(1);
  return r?.status;
}

/**
 * True when the company has an active return whose period ends inside [from, to] (any start date)
 * that is not prepared. Catches a draft left off-stagger after vatFilingFrequency or
 * vatPeriodStartMonth changed, which the exact-period lookup above cannot see.
 */
async function hasUnpreparedReturnEndingIn(
  companyId: string,
  from: string,
  to: string
): Promise<boolean> {
  const rows = await db
    .select({
      status: effectiveVatFilingStatus,
      start: sql<string>`${vatReturns.periodStart}::date::text`,
      end: sql<string>`${vatReturns.periodEnd}::date::text`,
    })
    .from(vatReturns)
    .where(
      and(
        eq(vatReturns.companyId, companyId),
        gte(vatReturns.periodEnd, dayStart(from)),
        lt(vatReturns.periodEnd, nextDay(to)),
        activeVatReturnFilter
      )
    );
  // Group by period: a period with a prepared (filed-first) return is covered even when a stray
  // draft exists for the same dates; a period with no prepared row blocks.
  const byPeriod = new Map<string, boolean>();
  for (const r of rows) {
    const key = `${r.start}|${r.end}`;
    byPeriod.set(key, (byPeriod.get(key) ?? false) || VAT_PREPARED_STATUSES.includes(r.status));
  }
  return [...byPeriod.values()].some((ok) => !ok);
}

router.use(authMiddleware);
// Multi-firm (R15-12): every bulk endpoint is scoped to the caller's firm.
router.use(requireFirmAccess());
const log = createLogger("firm-bulk");

// ─── OCR helpers ──────────────────────────────────────────────────────────────

const BULK_VALID_CATEGORIES = [
  "Office Supplies",
  "Utilities",
  "Travel",
  "Meals",
  "Rent",
  "Marketing",
  "Equipment",
  "Professional Services",
  "Insurance",
  "Maintenance",
  "Communication",
  "Other",
];

const BULK_OCR_PROMPT = `You are an expert receipt/invoice data extraction assistant for UAE businesses.
Extract receipt data and return a JSON object with EXACTLY these fields:
{
  "merchant": "Full business/store name",
  "date": "YYYY-MM-DD format",
  "subtotal": number (amount before VAT),
  "vatPercent": number (default 5 for UAE),
  "vatAmount": number (VAT amount),
  "total": number (final total including VAT),
  "currency": "AED or other 3-letter code",
  "category": "one of: ${BULK_VALID_CATEGORIES.join(", ")}",
  "confidence": number between 0 and 1
}
Return ONLY valid JSON. No markdown.`;

/** Untrusted model JSON: every field is coerced before use. */
interface BulkOcrJson {
  merchant?: unknown;
  date?: unknown;
  subtotal?: unknown;
  vatPercent?: unknown;
  vatAmount?: unknown;
  currency?: unknown;
  category?: unknown;
}

function extractJson(raw: string): BulkOcrJson {
  const fenced = raw.match(/```(?:json)?\s*([\s\S]*?)```/);
  return JSON.parse(fenced ? fenced[1].trim() : raw.trim());
}

const ALLOWED_OCR_MIME_TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp"];

function bulkOcrCaptureId(image: Buffer): string {
  // UUIDv8 derived from the bytes so retried uploads share the company/capture constraint.
  const hash = createHash("sha256").update("firm-bulk-ocr\0").update(image).digest();
  hash[6] = (hash[6] & 0x0f) | 0x80;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const hex = hash.toString("hex", 0, 16);
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

function validateBulkOcrMime(imageData: string): void {
  const dataUrlMatch = imageData.match(/^data:([^;]+);base64,/);
  if (!dataUrlMatch) {
    throw new DomainError("BULK_OCR_INVALID_IMAGE", 400, undefined, "Image must be a data URL");
  }
  const declaredMime = dataUrlMatch[1].toLowerCase();
  if (!ALLOWED_OCR_MIME_TYPES.includes(declaredMime)) {
    throw new DomainError(
      "BULK_OCR_INVALID_IMAGE",
      400,
      { mime: declaredMime },
      "Unsupported image MIME type"
    );
  }
}

export async function runOCR(
  dataUrl: string,
  anthropic: Anthropic | null,
  openai: OpenAI | null,
  signal: AbortSignal,
  ctx: AiContext
): Promise<{
  merchant: string;
  date: string;
  amount: number;
  vatAmount: number;
  currency: string;
  category: string;
}> {
  const anthropicModel = resolveOcrModel("anthropic");
  const openaiModel = resolveOcrModel("openai");
  let rawText = "";
  const failures: Array<{ provider: "Anthropic" | "OpenAI"; error: unknown }> = [];
  if (anthropic) {
    try {
      const match = dataUrl.match(/^data:([^;]+);base64,(.+)$/s);
      if (!match)
        throw new DomainError("BULK_OCR_INVALID_IMAGE", 400, undefined, "Invalid image data URL");
      const mediaType = match[1] as "image/jpeg" | "image/png" | "image/gif" | "image/webp";
      const base64Data = match[2];
      const response = await anthropic.messages.create(
        {
          model: anthropicModel,
          max_tokens: 1000,
          output_config: { effort: ANTHROPIC_EFFORT.ocr },
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "image",
                  source: { type: "base64", media_type: mediaType, data: base64Data },
                },
                { type: "text", text: BULK_OCR_PROMPT },
              ],
            },
          ],
        },
        { signal }
      );
      await recordAiUsage(ctx, "anthropic", anthropicModel, {
        inputTokens: response?.usage?.input_tokens,
        outputTokens: response?.usage?.output_tokens,
      });
      if (response.stop_reason === "refusal" || response.stop_reason === "max_tokens") {
        throw new Error(`Anthropic stopped early (${response.stop_reason})`);
      }
      const block = response.content.find((b) => b.type === "text");
      if (!block || block.type !== "text") throw new Error("Unexpected Anthropic response type");
      rawText = block.text;
    } catch (err) {
      signal.throwIfAborted();
      failures.push({ provider: "Anthropic", error: err });
      if (openai) {
        log.warn(
          { err: summarizeOcrProviderError(err) },
          "Anthropic bulk OCR failed; trying OpenAI"
        );
      }
    }
  }

  if (!rawText && openai) {
    signal.throwIfAborted();
    try {
      const aiResponse = await openai.chat.completions.create(
        {
          model: openaiModel,
          messages: [
            {
              role: "user",
              content: [
                { type: "image_url", image_url: { url: dataUrl, detail: "high" } },
                { type: "text", text: BULK_OCR_PROMPT },
              ],
            },
          ],
          response_format: { type: "json_object" },
          max_tokens: 1000,
        },
        { signal }
      );
      await recordAiUsage(ctx, "openai", openaiModel, {
        inputTokens: aiResponse?.usage?.prompt_tokens,
        outputTokens: aiResponse?.usage?.completion_tokens,
      });
      const raw = aiResponse.choices[0]?.message?.content;
      if (!raw)
        throw new DomainError("BULK_OCR_EMPTY_RESPONSE", 502, undefined, "Empty OCR response");
      rawText = raw;
    } catch (err) {
      signal.throwIfAborted();
      failures.push({ provider: "OpenAI", error: err });
    }
  }

  if (!rawText) {
    // A coded failure (bad image, empty response) is the caller's to see; provider text is not.
    const coded = failures
      .map((f) => f.error)
      .find(
        (e): e is DomainError =>
          e instanceof DomainError &&
          (e.code === "BULK_OCR_INVALID_IMAGE" || e.code === "BULK_OCR_EMPTY_RESPONSE")
      );
    if (coded) throw coded;
    throw new Error(
      failures.length ? formatProviderFailures(failures) : "No OCR API client available"
    );
  }

  const result = extractJson(rawText);
  const subtotal = parseFloat(String(result.subtotal)) || 0;
  const parsedVatPercent = parseFloat(String(result.vatPercent));
  const vatPercent = Number.isFinite(parsedVatPercent) ? parsedVatPercent : 5;
  const vatAmount = resolveBulkOcrVatAmount(result.vatAmount, subtotal, vatPercent);
  const category =
    typeof result.category === "string" && BULK_VALID_CATEGORIES.includes(result.category)
      ? result.category
      : "Other";
  let parsedDate = todayDubai();
  if (typeof result.date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(result.date)) {
    parsedDate = result.date;
  }

  return {
    merchant: result.merchant ? String(result.merchant).slice(0, 200) : "Unknown Merchant",
    date: parsedDate,
    amount: subtotal,
    vatAmount,
    currency: result.currency
      ? String(result.currency).slice(0, 3).toUpperCase()
      : DEFAULT_CURRENCY,
    category,
  };
}

// ─── POST /api/firm/bulk/ocr ──────────────────────────────────────────────────

const bulkOcrSchema = z.object({
  items: z
    .array(
      z.object({
        companyId: z.string().guid(),
        imageData: z.string().min(1),
        filename: z.string().optional(),
      })
    )
    .min(1)
    .max(20),
});

router.post(
  "/bulk/ocr",
  requireFirmPermission("firm.clients.write"),
  strictBody(bulkOcrSchema),
  withOcrDeadline(async (req, res, signal, waitForStep) => {
    const { id: userId } = req.user!;
    const { items } = parsedBody<z.output<typeof bulkOcrSchema>>(req);
    await waitForStep(
      resolveBulkTargets(
        firmContextOf(res),
        items.map((item) => item.companyId),
        { required: true, write: "documents.write" }
      )
    );

    const uploads = items.map((item) => {
      const bytes = Buffer.from(item.imageData.replace(/^data:[^;]+;base64,/, ""), "base64");
      assertUploadSize(bytes.length);
      return { ...item, captureId: bulkOcrCaptureId(bytes) };
    });
    const { anthropic, openai } = createOcrClients();
    if (!anthropic && !openai) {
      const notConfigured = publicAiError(new AiNotConfiguredError());
      return res
        .status(notConfigured.status)
        .json({ message: notConfigured.message, code: notConfigured.code });
    }

    const results: Array<{
      companyId: string;
      filename?: string;
      success: boolean;
      receiptId?: string;
      error?: string;
      code?: string;
      status?: number;
    }> = [];

    for (const item of uploads) {
      // True while the provider OCR call is in flight: only then is a failure the provider's.
      let ocrCallFailed = false;
      try {
        signal.throwIfAborted();
        validateBulkOcrMime(item.imageData);
        let receipt = await waitForStep(storage.getCapturedReceipt(item.companyId, item.captureId));
        if (!receipt) {
          // Monthly AI cap: checked per company before each uncached provider call. A duplicate
          // upload (cache hit above) never reaches here, so it stays free.
          await waitForStep(assertAiQuota(item.companyId));
          const ocrCtx: AiContext = { companyId: item.companyId, userId, task: "ocr" };
          ocrCallFailed = true;
          const extracted = await waitForStep(
            runOCR(item.imageData, anthropic, openai, signal, ocrCtx)
          );
          ocrCallFailed = false;
          const receiptDate = extracted.date ? new Date(extracted.date) : new Date();
          // Resolve the company's own rate (fx.getRate via resolveReceiptRate). No rate: store base
          // 0 with a NULL source so the receipt reads as "rate never resolved", never its face value.
          // A currency text that is not an ISO code (OCR "DIR", "DHS") must not lose the capture:
          // store it as given, unresolved (rate 1, base 0, NULL source).
          const quoted = await waitForStep(
            resolveReceiptRate(
              item.companyId,
              extracted.currency,
              receiptDate,
              null,
              db,
              true
            ).catch((err: unknown) => {
              if (err instanceof DomainError && err.code === "INVALID_CURRENCY") {
                return { rate: null, source: null };
              }
              throw err;
            })
          );
          const exchangeRate = quoted.rate ?? 1;
          // The unique capture ID makes this safe to retry even if COMMIT outlives the deadline.
          const saved = await waitForStep(
            storage.createCapturedReceipt(
              {
                companyId: item.companyId,
                captureId: item.captureId,
                merchant: extracted.merchant,
                date: extracted.date ? new Date(extracted.date) : null,
                amount: extracted.amount,
                vatAmount: extracted.vatAmount,
                currency: extracted.currency,
                exchangeRate,
                exchangeRateSource: quoted.source,
                baseCurrencyAmount:
                  quoted.rate === null
                    ? 0
                    : baseCurrencyAmountOf(extracted.amount, extracted.vatAmount, exchangeRate),
                category: extracted.category,
                posted: false,
                uploadedBy: userId,
              },
              true,
              signal
            )
          );
          if (!saved.receipt)
            throw new DomainError(
              "BULK_OCR_SAVE_FAILED",
              500,
              undefined,
              "Unable to save bulk OCR receipt"
            );
          receipt = saved.receipt;
        }
        results.push({
          companyId: item.companyId,
          filename: item.filename,
          success: true,
          receiptId: receipt.id,
        });
      } catch (err: unknown) {
        if (signal.aborted) {
          return res.status(504).json({ ...ocrTimeoutBody, results });
        }
        if (errorCode(err) === "AI_QUOTA_EXCEEDED") {
          results.push({
            companyId: item.companyId,
            filename: item.filename,
            success: false,
            error: errorMessage(err) || "Monthly AI usage limit reached for this company",
            code: "AI_QUOTA_EXCEEDED",
            status: 429,
          });
          continue;
        }
        // Our own validation errors are written for the caller; anything else (provider SDK text,
        // database errors) is logged and replaced by a fixed message.
        if (err instanceof AppError || err instanceof DomainError) {
          results.push({
            companyId: item.companyId,
            filename: item.filename,
            success: false,
            error: errorMessage(err) || "OCR failed",
            code: errorCode(err),
          });
          continue;
        }
        log.error(
          { err: summarizeOcrProviderError(err), companyId: item.companyId },
          "Bulk OCR item failed"
        );
        // A provider failure is the generic 502 text; any other fault is ours (database, rates).
        const publicError = ocrCallFailed
          ? publicAiError(err)
          : { message: "OCR failed", code: "BULK_OCR_FAILED" };
        results.push({
          companyId: item.companyId,
          filename: item.filename,
          success: false,
          error: publicError.message,
          code: publicError.code,
        });
      }
    }

    res.json({ results });
  })
);

const VAT_QUEUE_CONCURRENCY = 5;

/** How far a return has progressed, to pick the less advanced of two. */
function statusRank(status: string): number {
  if (["filed", "paid", "accepted"].includes(status)) return 3;
  if (status === "submitted") return 2;
  if (["pending_review", "ready"].includes(status)) return 1;
  return 0;
}

/** Maps `items` with at most `limit` workers in flight, keeping input order. */
async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const i = next++;
      out[i] = await fn(items[i]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return out;
}

// ─── POST /api/firm/bulk/vat-queue ────────────────────────────────────────────

router.post(
  "/bulk/vat-queue",
  strictBody(bulkScopeSchema),
  asyncHandler(async (req: Request, res: Response) => {
    // R15-07: shared bulk contract { companyIds?, period? } (docs/api/firm-bulk.md).
    const scope = parsedBody<z.output<typeof bulkScopeSchema>>(req);
    const targetIds = await resolveBulkTargets(firmContextOf(res), scope.companyIds);
    if (!(await requireFirmCompanyMfa(req.user!, res, targetIds))) return;
    const clientCompanies = await tagNrTableEligibility(
      targetIds.length
        ? await db.select().from(companies).where(inArray(companies.id, targetIds))
        : []
    );

    // Figures come only from the VAT 201 engine (credit notes, bad-debt relief, zero-rated, exempt,
    // out-of-scope, reverse charge and tax-point rules). With no period given each company is read
    // for its own current VAT period (T-068); a requested period applies to every company.
    const now = new Date();
    const requested = scope.period ? resolveBulkPeriod(scope.period) : null;
    const groupMembers = await vatGroupMembership(clientCompanies.map((c) => c.id));
    // The representative's row aggregates its group (computeVat201 includeGroup), which reads the
    // member ledgers even outside targetIds; only that aggregate is returned, the same one the
    // representative's own VAT return shows under recorded member authority. Membership for a
    // period is decided once per representative and period (representativePeriodScope): the group
    // frozen on its closed return(s), or today's group while the period is open, on both the
    // representative's figure and the members' exclusion.
    // A group return is filed on the company that owns it (read from the return the filing-scope
    // seam attributed, not from today's membership): name it only when the firm may see that
    // company (tenancy) and the caller passes its own MFA requirement, which the handler applied
    // to the targets above but not to this company read outside them.
    const accessible = new Set(await listAccessibleClientIds(firmContextOf(res)));
    const nameLookups = new Map<string, Promise<string | undefined>>();
    const visibleName = (id: string) => {
      let lookup = nameLookups.get(id);
      if (!lookup) {
        lookup = (async () => {
          if (!accessible.has(id)) return undefined;
          if (req.user!.isAdmin !== true && (await firmMfaRequirement([id], req.user!))) {
            return undefined;
          }
          const [c] = await db
            .select({ name: companies.name })
            .from(companies)
            .where(eq(companies.id, id));
          return c?.name;
        })();
        nameLookups.set(id, lookup);
      }
      return lookup;
    };
    const targetSet = new Set(clientCompanies.map((c) => c.id));
    const scopeLookups = new Map<string, Promise<RepPeriodScope>>();
    const repScopeFor = (repId: string, p: { from: string; to: string }) => {
      const key = `${repId}|${p.from}|${p.to}`;
      let lookup = scopeLookups.get(key);
      if (!lookup) {
        lookup = (async (): Promise<RepPeriodScope> => {
          // A representative outside the targets is read only for this decision, and only when
          // the caller may see it (tenancy + MFA, as for the name); otherwise members stay out.
          if (!targetSet.has(repId) && (await visibleName(repId)) === undefined) {
            return { kind: "uncertain" };
          }
          return representativePeriodScope(repId, p);
        })();
        scopeLookups.set(key, lookup);
      }
      return lookup;
    };
    // One closure read per company and period (T-100), shared by the coverage attribution and the
    // double-filing check; the owners are cached too (T-098), so the member's own row and the
    // representative's check of that member share them.
    const closuresFor = createVatClosureReader();
    const ownerLookups = new Map<string, Promise<Set<string>>>();
    const groupOwnersFor = (companyId: string, p: { from: string; to: string }) => {
      const key = `${companyId.toLowerCase()}|${p.from}|${p.to}`;
      let lookup = ownerLookups.get(key);
      if (!lookup) {
        lookup = (async () =>
          doubleFilingGroupOwners(companyId, p, await closuresFor(companyId, p)))();
        ownerLookups.set(key, lookup);
      }
      return lookup;
    };
    // The return for exactly this period (none = "not started"); see returnStatusForPeriod.
    const returnStatusFor = returnStatusForPeriod;

    const queue = await mapWithConcurrency(
      clientCompanies,
      VAT_QUEUE_CONCURRENCY,
      async (company) => {
        const p = resolveVatQueuePeriod(company, requested, now);
        const membership = groupMembers.get(company.id);
        // "Filed by group" for every row (also a company that has left the group or is now a
        // representative) when the filing-scope seam (the posting lock's evidence: a return whose
        // frozen group scope lists this company, drafts only under member authority) attributes
        // the WHOLE period to group returns. The attributed return's company, name and effective
        // status are shown; one the caller may not see yields the nameless state. A period with a
        // middle gap (no group return for part of it) is not filed by group, not a partial claim:
        // showing the least advanced status would read as a complete group filing.
        let filedByGroup: {
          companyId: string | null;
          companyName: string | null;
          status: string | null;
        } | null = null;
        // One attribution read per row (T-085); also says whether the period is only partly
        // carried by a group return, which keeps its standalone figure out of the totals.
        const { covering, partial } = await groupCoverageForPeriod(
          company.id,
          p,
          await closuresFor(company.id, p)
        );
        if (covering) {
          // With several returns the least advanced one is shown.
          let lowest: { companyId: string; companyName: string; status: string } | null = null;
          let visible = true;
          for (const r of covering) {
            const name = await visibleName(r.companyId);
            const status =
              name === undefined ? undefined : await returnStatusFor(r.companyId, r, r.returnId);
            if (name === undefined || status === undefined) {
              visible = false;
              break;
            }
            if (!lowest || statusRank(status) < statusRank(lowest.status)) {
              lowest = { companyId: r.companyId, companyName: name, status };
            }
          }
          filedByGroup =
            visible && lowest ? lowest : { companyId: null, companyName: null, status: null };
        }
        // One scope rule per representative and period decides the representative's group
        // figure and which members are kept out.
        const isRep = membership?.representativeId === company.id;
        const scope: RepPeriodScope = membership
          ? await repScopeFor(membership.representativeId, p)
          : { kind: "open" };
        let vatGroupMember = membership !== undefined;
        let asRepresentative = false;
        let filingVatGroup: VerifiedVatGroup | null | undefined;
        if (scope.kind === "open") {
          asRepresentative = isRep;
        } else if (scope.kind === "frozen") {
          const inScope = scope.group?.memberIds.includes(company.id.toLowerCase()) ?? false;
          // A company the frozen scope does not list (it filed on its own, or joined later) is
          // counted standalone; a representative that filed standalone is its own row.
          vatGroupMember = inScope;
          if (isRep && inScope) {
            asRepresentative = true;
            filingVatGroup = scope.group;
          }
        }
        // A row another group's return carries, or only partly carries, is never the group row.
        if (covering || partial) asRepresentative = false;
        // T-098: a contradictory double filing (the company's own closed return AND an authorised
        // group return listing it, same days) flags this row. The representative's row is flagged
        // when a member its frozen scope lists is in that state; a member read outside the targets
        // goes through the same tenancy + MFA gate as the names.
        let doubleFiling = (await groupOwnersFor(company.id, p)).size > 0;
        if (!doubleFiling && asRepresentative && scope.kind === "frozen" && scope.group) {
          const repKey = company.id.toLowerCase();
          for (const memberId of scope.group.memberIds) {
            if (memberId === repKey) continue;
            // Known limit (T-100): a conflicting member the caller may not see (tenancy or MFA) is
            // skipped, so the contradiction is silent for that caller. Deliberate: flagging it
            // would reveal that the hidden company has filed its own return.
            if (!targetSet.has(memberId) && (await visibleName(memberId)) === undefined) continue;
            if ((await groupOwnersFor(memberId, p)).has(repKey)) {
              doubleFiling = true;
              break;
            }
          }
        }
        return buildVatQueueRow(company, {
          requested,
          now,
          periodStatus: await returnStatusFor(company.id, p),
          vatGroupMember,
          groupRepresentative: asRepresentative,
          filingVatGroup,
          partialGroupCoverage: partial,
          doubleFiling,
          filedByGroup,
          onError: (err) =>
            log.error(
              { companyId: company.id, err: errorMessage(err) },
              "bulk vat-queue: VAT 201 computation failed"
            ),
        });
      }
    );

    res.json(queue);
  })
);

// ─── POST /api/firm/bulk/invoices ─────────────────────────────────────────────

const bulkInvoicesSchema = z.object({
  companyIds: zBulkCompanyIds,
  period: zBulkPeriod.optional(),
  serviceDescription: z.string().min(1).max(500),
  amount: z.number().transform((amount, ctx) => {
    const result = zPositiveFils.safeParse(amount);
    if (result.success) return result.data;
    for (const issue of result.error.issues)
      ctx.addIssue({ code: "custom", message: issue.message });
    return z.NEVER;
  }),
  vatRate: z
    .number()
    .refine(isUaeVatRateFraction, "VAT rate must be 0% or 5%")
    .default(UAE_VAT_RATE),
});

router.post(
  "/bulk/invoices",
  requireFirmPermission("firm.clients.write"),
  strictBody(bulkInvoicesSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const { serviceDescription, amount, vatRate, ...scope } =
      parsedBody<z.output<typeof bulkInvoicesSchema>>(req);
    const companyIds = await resolveBulkTargets(firmContextOf(res), scope.companyIds, {
      required: true,
      write: "documents.write",
    });

    const targetCompanies = await db
      .select({ id: companies.id, name: companies.name })
      .from(companies)
      .where(inArray(companies.id, companyIds));

    const date = todayIso();
    // T-334: an optional Idempotency-Key makes a retry or double-click return each client's
    // existing draft (no second draft, no second monthly slot). The key is derived per company.
    const bulkKey = idempotencyKeyOf(req.headers["idempotency-key"]);

    const results: Array<{
      companyId: string;
      companyName: string;
      success: boolean;
      invoiceId?: string;
      invoiceNumber?: string;
      replayed?: boolean;
      error?: string;
      code?: string;
    }> = [];

    for (const company of targetCompanies) {
      try {
        const { invoice, replayed } = await createInvoiceDraft(
          company.id,
          {
            customerName: company.name,
            customerTrn: undefined,
            date,
            currency: DEFAULT_CURRENCY,
            lines: [
              {
                description: serviceDescription,
                quantity: 1,
                unitPrice: amount,
                vatRate,
                vatSupplyType: vatRate === 0 ? "zero_rated" : "standard_rated",
              },
            ],
          },
          { idempotencyKey: bulkKey ? `bulk:${bulkKey}:${company.id}` : undefined }
        );

        results.push({
          companyId: company.id,
          companyName: company.name,
          success: true,
          invoiceId: invoice.id,
          invoiceNumber: invoice.number,
          replayed,
        });
      } catch (err: unknown) {
        results.push({
          companyId: company.id,
          companyName: company.name,
          success: false,
          error: err instanceof AppError ? err.message : "Invoice creation failed",
          code: err instanceof AppError ? err.code : undefined,
        });
      }
    }

    res.json({ results });
  })
);

// ─── POST /api/firm/bulk/period-close ────────────────────────────────────────

// R15-07: same contract as every bulk endpoint — period is optional (default:
// current quarter) instead of the old required free-text field.
router.post(
  "/bulk/period-close",
  strictBody(bulkScopeSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const scope = parsedBody<z.output<typeof bulkScopeSchema>>(req);
    const resolved = resolveBulkPeriod(scope.period);
    const period = resolved.label;
    const companyIds = await resolveBulkTargets(firmContextOf(res), scope.companyIds);
    if (companyIds.length === 0) return res.json([]);

    const targetCompanies = await tagNrTableEligibility(
      await db.select().from(companies).where(inArray(companies.id, companyIds))
    );

    // T-115: every check is scoped to the period being closed ([first day, day after last day)).
    const periodFrom = dayStart(resolved.start);
    const periodTo = nextDay(resolved.end);
    // trialBalanceOk is all-time on purpose: a ledger imbalance has no period (a one-sided entry
    // is wrong whichever period it is dated in), and the seam takes no date range. A company with
    // no posted entries is balanced.
    const ledgerChecks = await ledgerBalanceCheckByCompany(targetCompanies.map((c) => c.id));

    // A group return is accepted for a member only from a company the firm may see (tenancy + MFA).
    const accessible = new Set(await listAccessibleClientIds(firmContextOf(res)));
    const mayUse = new Map<string, Promise<boolean>>();
    const mayUseReturnOf = (id: string) => {
      let r = mayUse.get(id);
      if (!r) {
        r = (async () =>
          accessible.has(id) &&
          (req.user!.isAdmin === true || !(await firmMfaRequirement([id], req.user!))))();
        mayUse.set(id, r);
      }
      return r;
    };
    const closuresFor = createVatClosureReader();
    const prepared = (status: string | undefined) =>
      status !== undefined && VAT_PREPARED_STATUSES.includes(status);
    // A current group member is filed on its representative's stagger, but only when the group
    // has recorded member authority and lists the company. The representative may sit outside the
    // targets, so only its stagger settings are read, on demand.
    const groupMembers = await vatGroupMembership(targetCompanies.map((c) => c.id));
    type StaggerSource = {
      name: string;
      vatFilingFrequency: string | null;
      vatPeriodStartMonth: number | null;
      companyType: string | null;
      nrTableEligible: boolean;
    };
    const staggerLookups = new Map<string, Promise<StaggerSource | undefined>>();
    const staggerOwner = (id: string) => {
      let lookup = staggerLookups.get(id);
      if (!lookup) {
        lookup = (async () => {
          const [row] = await db
            .select({
              id: companies.id,
              name: companies.name,
              vatFilingFrequency: companies.vatFilingFrequency,
              vatPeriodStartMonth: companies.vatPeriodStartMonth,
              companyType: companies.companyType,
              nrTableEligible: sql<boolean>`${nrTableEligibleSql("companies.id")}`,
            })
            .from(companies)
            .where(eq(companies.id, id));
          return row;
        })();
        staggerLookups.set(id, lookup);
      }
      return lookup;
    };
    const authorizedGroupLookups = new Map<string, Promise<string[] | null>>();
    const authorizedMembersOf = (repId: string) => {
      let lookup = authorizedGroupLookups.get(repId);
      if (!lookup) {
        lookup = (async () => {
          const g = await loadVatGroupForRepresentative(repId);
          return g && g.memberAuthority === "settings.company" ? g.memberIds : null;
        })();
        authorizedGroupLookups.set(repId, lookup);
      }
      return lookup;
    };

    const statuses = await Promise.all(
      targetCompanies.map(async (company) => {
        const issues: string[] = [];

        // Unposted receipts dated in the period. An undated receipt counts by its upload time as
        // a Dubai day (UTC+4, the localDateSql convention); a dated one is compared as stored.
        const receiptDate = sql`coalesce(${receipts.date}, ${sql.raw(localDateSql("receipts.created_at"))}::timestamp)`;
        const [unpostedReceipts] = await db
          .select({ cnt: count() })
          .from(receipts)
          .where(
            and(
              eq(receipts.companyId, company.id),
              eq(receipts.posted, false),
              gte(receiptDate, periodFrom),
              lt(receiptDate, periodTo)
            )
          );
        const allReceiptsPosted = Number(unpostedReceipts?.cnt ?? 0) === 0;
        if (!allReceiptsPosted) issues.push(`${unpostedReceipts?.cnt} unposted receipt(s)`);

        // Check unreconciled bank transactions
        const [unreconciledTx] = await db
          .select({ cnt: count() })
          .from(bankTransactions)
          .where(
            and(
              eq(bankTransactions.companyId, company.id),
              eq(bankTransactions.isReconciled, false),
              gte(bankTransactions.transactionDate, periodFrom),
              lt(bankTransactions.transactionDate, periodTo)
            )
          );
        const bankRecDone = Number(unreconciledTx?.cnt ?? 0) === 0;
        if (!bankRecDone) issues.push(`${unreconciledTx?.cnt} unreconciled transaction(s)`);

        // VAT: the filing periods (stagger and frequency, as the filing uses) that end inside the
        // closing period each need an active prepared return. A current member of an authorised
        // VAT group is filed by the representative, so its periods follow the representative's
        // stagger (a member that joined mid-period falls back to its own stagger and returns). A
        // period carried by a VAT group return (read from the frozen filing scope under recorded
        // member authority, never today's membership) is accepted only when the firm may see the
        // company that owns that return. Only a company that files no VAT return (explicitly
        // "Non-registered", see isVatRegistered) and is no group member is "not_applicable", as is
        // a window with no VAT period ending in it; a non-registered non-member with only its own
        // prepared return is still "not_applicable" (the UI shows a tick for "prepared"; a visible
        // group return that carries its period does show "prepared"). A group member that is not registered still
        // runs the group coverage check: nothing prepared for it blocks.
        const registered = isVatRegistered(company);
        const member = groupMembers.has(company.id);
        const repId = groupMembers.get(company.id)?.representativeId;
        let rep: StaggerSource | undefined;
        let repHidden = false;
        if (repId && repId !== company.id) {
          const memberIds = await authorizedMembersOf(repId);
          if (memberIds?.includes(company.id.toLowerCase())) {
            if (await mayUseReturnOf(repId)) rep = await staggerOwner(repId);
            else repHidden = true;
          }
        }
        const evaluate = async (stagger: StaggerSource) => {
          // Always computed: a non-registered company that is not a current member is skipped
          // below only when nothing carries the period, so a former member whose period sits in a
          // group return the firm cannot use still blocks.
          const periods = vatPeriods(
            stagger.vatFilingFrequency,
            resolveNrClientVatPeriodStartMonth(
              stagger.name,
              stagger.vatPeriodStartMonth,
              stagger.companyType ?? "client",
              stagger.nrTableEligible
            ),
            resolved.start,
            resolved.end
          );
          let blocked = false;
          let uncovered = false;
          let evidence = false;
          let hiddenCarrier = false;
          let groupEvidence = false;
          for (const vp of periods) {
            const win = { from: vp.start, to: vp.end };
            const ownStatus = await returnStatusForPeriod(company.id, win);
            if (prepared(ownStatus)) {
              evidence = true;
              continue;
            }
            const { covering, partial } = await groupCoverageForPeriod(
              company.id,
              win,
              await closuresFor(company.id, win)
            );
            // An own active return that is not prepared (a draft) blocks whatever the registration
            // type: a deregistered company whose final return is still a draft must not close as
            // ready. A non-registered company with no return record, even with a TRN on the row,
            // stays not_applicable: with nothing started there is no return to block on, and
            // isVatRegistered deliberately keys on the registration type alone.
            const ownUnprepared = ownStatus !== undefined;
            if (!registered && !member && !partial && !covering && !ownUnprepared) continue;
            let byGroup = !!covering && covering.length > 0;
            let hidden = false;
            for (const r of covering ?? []) {
              if (!(await mayUseReturnOf(r.companyId))) {
                byGroup = false;
                hidden = true;
                break;
              }
              if (!prepared(await returnStatusForPeriod(r.companyId, r, r.returnId))) {
                byGroup = false;
                break;
              }
            }
            if (!byGroup) {
              blocked = true;
              hiddenCarrier = hidden;
              uncovered = !covering || covering.length === 0;
              break;
            }
            evidence = true;
            groupEvidence = true;
          }
          return { blocked, uncovered, evidence, hiddenCarrier, groupEvidence };
        };
        let vat = repHidden
          ? {
              blocked: true,
              uncovered: false,
              evidence: false,
              hiddenCarrier: true,
              groupEvidence: false,
            }
          : await evaluate(rep ?? company);
        // Heuristic for a member that joined mid-period: when nothing group-carries the company
        // on the representative's periods, its own periods and own returns decide, and only a
        // pass that found a prepared return replaces the block. There is no join-date check, so
        // "joined mid-period" cannot be told from "the group return is not started yet": an own
        // pass with no period in the window, or nothing prepared, leaves the company blocked.
        if (rep && vat.blocked && vat.uncovered) {
          const own = await evaluate(company);
          if (!own.blocked && own.evidence) vat = own;
        }
        // A Non-registered non-member also blocks on any own active unprepared return ending in
        // the window, whatever its start date (a draft left off-stagger by a frequency or start
        // month change). A prepared off-stagger return gives no evidence: stays not_applicable.
        if (
          !vat.blocked &&
          !registered &&
          !member &&
          (await hasUnpreparedReturnEndingIn(company.id, resolved.start, resolved.end))
        ) {
          vat = { ...vat, blocked: true, uncovered: false, hiddenCarrier: false };
        }
        const vatBlocked = vat.blocked;
        const vatState: "prepared" | "not_prepared" | "not_applicable" = vatBlocked
          ? "not_prepared"
          : vat.evidence && (registered || member || vat.groupEvidence)
            ? "prepared"
            : "not_applicable";
        const vatPrepared = vatState === "prepared";
        if (vatBlocked) {
          issues.push(
            vat.hiddenCarrier
              ? "VAT period carried by a group return you cannot access"
              : "VAT return not prepared"
          );
        }

        const ledger = ledgerChecks.get(company.id);
        const trialBalanceOk = (ledger?.differenceFils ?? 0) === 0;
        if (!trialBalanceOk) {
          issues.push(
            `Trial balance out of balance by ${aed(ledger?.differenceFils ?? 0).toFixed(2)} AED`
          );
        }

        return {
          companyId: company.id,
          companyName: company.name,
          period,
          checks: {
            trialBalanceOk,
            bankRecDone,
            allReceiptsPosted,
            vatPrepared,
            vatState,
          },
          issues,
          readyToClose: issues.length === 0,
        };
      })
    );

    res.json(statuses);
  })
);

// ─── GET /api/firm/bulk/bank-import-status ────────────────────────────────────

router.get(
  "/bulk/bank-import-status",
  asyncHandler(async (req: Request, res: Response) => {
    const companyIds = await resolveBulkTargets(firmContextOf(res), undefined);
    if (!(await requireFirmCompanyMfa(req.user!, res, companyIds))) return;
    if (!companyIds.length) return res.json([]);
    const clientCompanies = await db
      .select({ id: companies.id, name: companies.name })
      .from(companies)
      .where(inArray(companies.id, companyIds));

    const statuses = await Promise.all(
      clientCompanies.map(async (company) => {
        const [lastImport] = await db
          .select({ lastDate: max(bankTransactions.createdAt) })
          .from(bankTransactions)
          .where(eq(bankTransactions.companyId, company.id));

        const [totalTx] = await db
          .select({ cnt: count() })
          .from(bankTransactions)
          .where(eq(bankTransactions.companyId, company.id));

        const [reconciledTx] = await db
          .select({ cnt: count() })
          .from(bankTransactions)
          .where(
            and(eq(bankTransactions.companyId, company.id), eq(bankTransactions.isReconciled, true))
          );

        const [unreconciledTx] = await db
          .select({ cnt: count() })
          .from(bankTransactions)
          .where(
            and(
              eq(bankTransactions.companyId, company.id),
              eq(bankTransactions.isReconciled, false)
            )
          );

        const total = Number(totalTx?.cnt ?? 0);
        const reconciled = Number(reconciledTx?.cnt ?? 0);
        const unreconciled = Number(unreconciledTx?.cnt ?? 0);
        const matchRate = total > 0 ? Math.round((reconciled / total) * 100) : 0;

        return {
          companyId: company.id,
          companyName: company.name,
          lastImportDate: lastImport?.lastDate ?? null,
          unreconciledCount: unreconciled,
          totalTransactions: total,
          matchRate,
        };
      })
    );

    res.json(statuses);
  })
);

// ─── POST /api/firm/bulk/journal-import (R15-16) ──────────────────────────────
// One CSV for many clients; each entry validated per client and posted through
// server/ledger. dryRun validates only. Per-row errors are returned.

const journalImportSchema = z.object({
  csv: z.string().min(1, "csv is required").max(2_000_000, "csv is limited to 2 MB"),
  dryRun: z.boolean().optional(),
});

router.post(
  "/bulk/journal-import",
  requireFirmPermission("firm.bulk.run"),
  strictBody(journalImportSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const body = parsedBody<z.output<typeof journalImportSchema>>(req);
    const ctx = firmContextOf(res);
    const plan = await prepareJournalImport(ctx, body.csv);
    await assertFirmLinkAllowsWrite(ctx, plan.companyIds, "ledger.post");
    if (!(await requireFirmCompanyMfa(req.user!, res, plan.companyIds))) return;
    const result = await importJournalsAcrossClients(ctx, plan, {
      dryRun: body.dryRun,
      req,
    });
    const status = result.summary.posted + result.summary.replayed > 0 || body.dryRun ? 200 : 422;
    res.status(status).json(result);
  })
);

// ─── POST /api/firm/bulk/report-pack (R15-16) ────────────────────────────────
// Zip of one trial-balance workbook per client for the period.

router.post(
  "/bulk/report-pack",
  strictBody(bulkScopeSchema),
  asyncHandler(async (req: Request, res: Response) => {
    const scope = parsedBody<z.output<typeof bulkScopeSchema>>(req);
    const ctx = firmContextOf(res);
    const companyIds = await resolveBulkTargets(ctx, scope.companyIds);
    if (companyIds.length === 0) {
      return res.status(400).json({
        message: "Validation error",
        code: "BULK_VALIDATION_ERROR",
        fields: { companyIds: ["No accessible clients to include"] },
      });
    }
    if (!(await requireFirmCompanyMfa(req.user!, res, companyIds))) return;
    const period = resolveBulkPeriod(scope.period);
    const pack = await buildReportPack(ctx, companyIds, period);
    res.setHeader("Content-Type", "application/zip");
    res.setHeader(
      "Content-Disposition",
      `attachment; filename="client-report-pack-${period.start}-${period.end}.zip"`
    );
    res.setHeader("X-Report-Pack-Files", String(pack.files.length));
    res.send(Buffer.from(pack.zip));
  })
);

// ─── Registration ──────────────────────────────────────────────────────────────

export function registerFirmBulkRoutes(app: Express): void {
  app.use("/api/firm", router);
}
