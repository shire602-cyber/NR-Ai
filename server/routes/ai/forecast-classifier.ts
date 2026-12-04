import { todayDubai } from "@shared/accounting-date";
import { localizedCodeBody, sizeErrorBody } from "../../http/upload-errors";
// Cash-flow forecast, classification feedback, receipt autopilot and classifier config handlers.
// Handlers moved from ai.routes.ts (R20-09); the route registrations (paths and
// middleware order) stay in ai.routes.ts.
import { DomainError } from "../../errors";
import type { Request, Response } from "express";
import {
  STORED_FORECAST_BASIS,
  readStoredForecast,
  regenerateStoredForecast,
} from "../../services/cashflow-forecast.service";
import { UploadRejectedError, inspectUpload } from "../../services/upload-guard";
import { safeCategorisationReason } from "../../../shared/server-copy";
import {
  assertWithinStorageQuota,
  deleteReceiptImage,
  saveReceiptFile,
} from "../../services/fileStorage";
import {
  getClassifierConfig,
  getModelStats,
  setClassifierConfig,
} from "../../services/training-data.service";
import { parsedBody } from "../../http/parsed-body";
import {
  recordClassificationFeedback,
  runAutopilot,
} from "../../services/receipt-autopilot.service";
import { storage } from "../../storage";
import { z } from "zod";
import { forecastCashflowBody, log, sendAiError } from "./shared";
import {
  autopilotProcessBody,
  classificationFeedbackBody,
  classifierConfigPatchBody,
} from "./bodies";

// ===========================================
// Phase 2: Receipt Autopilot endpoints
// ===========================================

const companyIdQuerySchema = z.object({
  companyId: z.string().guid(),
});

/** POST /api/ai/forecast-cashflow */
export const handlePostAiForecastCashflow = async (req: Request, res: Response) => {
  const body = parsedBody<z.infer<typeof forecastCashflowBody>>(req);
  const userId = req.user!.id;
  if (!(await storage.hasCompanyAccess(userId, body.companyId))) {
    return res.status(404).json({ code: "COMPANY_NOT_FOUND", message: "Company not found" });
  }
  const months = body.forecastMonths ?? (body.days ? Math.max(1, Math.ceil(body.days / 30)) : 3);
  const result = await regenerateStoredForecast(body.companyId, { months });
  if (result.insufficientData) {
    throw new DomainError(
      "INSUFFICIENT_DATA",
      400,
      { insights: result.insights, insightMessages: result.insightMessages },
      "Add invoices, vendor bills or scheduled cash items before generating a cash-flow forecast."
    );
  }
  res.json({
    basis: STORED_FORECAST_BASIS,
    forecasts: result.forecasts,
    insights: result.insights,
    insightMessages: result.insightMessages,
  });
};

/** GET /api/companies/:companyId/forecasts */
export const handleGetCompaniesForecasts = async (req: Request, res: Response) => {
  try {
    const { companyId } = req.params;
    // Rows from the pre-0112 fabricated model are regenerated on read.
    const forecasts = await readStoredForecast(companyId);
    res.json(forecasts);
  } catch (error: unknown) {
    sendAiError(res, error);
  }
};

/** POST /api/ai/classification-feedback */
export const handlePostAiClassificationFeedback = async (req: Request, res: Response) => {
  try {
    const userId = req.user!.id;
    const body = parsedBody<z.infer<typeof classificationFeedbackBody>>(req);
    const { classificationId, wasAccepted, userSelectedAccountId } = body;

    // Verify the classification belongs to a company the caller can access
    // BEFORE mutating it. Without this read-then-check, a malicious user
    // could mutate (and corrupt the training data of) any tenant's row by
    // submitting that row's id.
    const existing = await storage.getTransactionClassification(classificationId);
    if (!existing) {
      return res
        .status(404)
        .json({ code: "CLASSIFICATION_NOT_FOUND", message: "Classification not found" });
    }
    const hasAccess = await storage.hasCompanyAccess(userId, existing.companyId);
    if (!hasAccess) {
      // Same body as a missing classification: no row-existence oracle.
      return res
        .status(404)
        .json({ code: "CLASSIFICATION_NOT_FOUND", message: "Classification not found" });
    }

    // Cross-tenant guard: a feedback submission for our own classification id
    // could still smuggle a sibling company's accountId into the row. That
    // bad row then leaks back via training-data joins (e.g. autonomous-gl's
    // few-shot prompt joins user_selected_account_id and would pull the
    // foreign account name into another tenant's OpenAI context). Reject
    // outright when the account doesn't belong to this classification's
    // company.
    if (typeof userSelectedAccountId === "string") {
      const account = await storage.getAccount(userSelectedAccountId, existing.companyId);
      if (!account) {
        return res.status(403).json({
          code: "ACCOUNT_NOT_IN_COMPANY",
          message: "userSelectedAccountId does not belong to this company",
        });
      }
    }

    // Single write via recordClassificationFeedback — also invalidates the
    // cached classifier model and re-evaluates the accuracy failsafe for the
    // company that owns this classification.
    await recordClassificationFeedback(
      existing.companyId,
      classificationId,
      wasAccepted,
      userSelectedAccountId
    );

    const classification = await storage.getTransactionClassification(classificationId);
    // Rows copied before T-237 can carry the provider's raw error text: mask it on the way out.
    res.json(
      classification
        ? { ...classification, aiReason: safeCategorisationReason(classification.aiReason) }
        : classification
    );
  } catch (error: unknown) {
    sendAiError(res, error);
  }
};

/** POST /api/ai/autopilot/process */
export const handlePostAiAutopilotProcess = async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const body = parsedBody<z.infer<typeof autopilotProcessBody>>(req);
  const { companyId, ocr } = body;
  const hasAccess = await storage.hasCompanyAccess(userId, companyId);
  if (!hasAccess)
    return res.status(404).json({ code: "COMPANY_NOT_FOUND", message: "Company not found" });

  // Persist any submitted image bytes through the sanitizing helper so the
  // DB only ever sees a server-generated relative path under uploads/receipts.
  let safeImagePath: string | null = null;
  let fileFacts: { contentSha256: string; fileMime: string; fileSize: number } | null = null;
  if (ocr.imageData) {
    try {
      const inspected = await inspectUpload(ocr.imageData);
      await assertWithinStorageQuota(companyId, inspected.size);
      safeImagePath = await saveReceiptFile(inspected.buffer, {
        mime: inspected.mime,
        ext: inspected.ext,
      });
      fileFacts = {
        contentSha256: inspected.sha256,
        fileMime: inspected.mime,
        fileSize: inspected.size,
      };
    } catch (err) {
      if (err instanceof UploadRejectedError) {
        return res
          .status(err.status)
          .json(
            err.code === "FILE_TOO_LARGE"
              ? sizeErrorBody(req, err.code)
              : { message: err.message, code: err.code }
          );
      }
      throw err;
    }
  }

  const result = await runAutopilot(companyId, userId, {
    merchant: ocr.merchant.slice(0, 200),
    amount: ocr.amount,
    vatAmount: ocr.vatAmount,
    total: ocr.total,
    currency: ocr.currency,
    date: ocr.date || todayDubai(),
    lineItems: ocr.lineItems,
    rawText: ocr.rawText ?? null,
    imagePath: safeImagePath,
    imageData: null,
    ...(fileFacts ?? {}),
    // T-305: a manual submit can race with email intake on the same file; the loser reuses the
    // existing receipt instead of creating or posting a second one.
    ...(fileFacts ? { reuseExistingByContentSha256: true } : {}),
  });
  if (result.alreadyExisted) {
    // The receipt already has its file; drop the copy saved for this resubmit (best effort).
    if (safeImagePath) {
      await deleteReceiptImage(safeImagePath).catch((err) =>
        log.warn({ err }, "autopilot: could not remove duplicate receipt file")
      );
    }
    // 200 with the existing receipt id and a localized outcome: nothing was created or posted.
    return res.json({ ...result, ...localizedCodeBody(req, "RECEIPT_ALREADY_CAPTURED") });
  }
  res.json(result);
};

/** GET /api/ai/classifier-stats */
export const handleGetAiClassifierStats = async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const parsed = companyIdQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ code: "COMPANY_ID_REQUIRED", message: "companyId is required (uuid)" });
  }
  const { companyId } = parsed.data;
  const hasAccess = await storage.hasCompanyAccess(userId, companyId);
  if (!hasAccess)
    return res.status(404).json({ code: "COMPANY_NOT_FOUND", message: "Company not found" });
  const stats = await getModelStats(companyId);
  res.json(stats);
};

/** GET /api/ai/classifier-config */
export const handleGetAiClassifierConfig = async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const parsed = companyIdQuerySchema.safeParse(req.query);
  if (!parsed.success) {
    return res
      .status(400)
      .json({ code: "COMPANY_ID_REQUIRED", message: "companyId is required (uuid)" });
  }
  const { companyId } = parsed.data;
  const hasAccess = await storage.hasCompanyAccess(userId, companyId);
  if (!hasAccess)
    return res.status(404).json({ code: "COMPANY_NOT_FOUND", message: "Company not found" });
  const config = await getClassifierConfig(companyId);
  res.json(config);
};

/** PATCH /api/ai/classifier-config */
export const handlePatchAiClassifierConfig = async (req: Request, res: Response) => {
  const userId = req.user!.id;
  const body = parsedBody<z.infer<typeof classifierConfigPatchBody>>(req);
  const { companyId, mode, accuracyThreshold, autopilotEnabled, autopostThreshold } = body;
  const hasAccess = await storage.hasCompanyAccess(userId, companyId);
  if (!hasAccess)
    return res.status(404).json({ code: "COMPANY_NOT_FOUND", message: "Company not found" });
  const patch: Partial<{
    mode: "hybrid" | "openai_only";
    accuracyThreshold: number;
    autopilotEnabled: boolean;
    autopostThreshold: number;
  }> = {};
  if (mode !== undefined) patch.mode = mode;
  if (accuracyThreshold !== undefined) patch.accuracyThreshold = accuracyThreshold;
  if (autopilotEnabled !== undefined) patch.autopilotEnabled = autopilotEnabled;
  if (autopostThreshold !== undefined) patch.autopostThreshold = autopostThreshold;
  const config = await setClassifierConfig(companyId, patch);
  res.json(config);
};
