// Request bodies for the AI handlers that read req.body directly. Each is applied with
// strictBody(...) at its registration in ai.routes.ts, so handlers only ever see the parsed,
// canonical body (R17-20). companyId stays client-supplied here: the handlers (or
// requireCompanyAccess("body")) verify access to it.
import { z } from "zod";
import { TONE_PRESET_NAMES } from "../../services/ai/data-blocks";

const companyId = z.string().min(1).max(64);

export const detectAnomaliesBody = z
  .object({ companyId, locale: z.string().max(16).optional() })
  .strict();

export const resolveAnomalyAlertBody = z.object({ note: z.string().max(2000).nullish() }).strict();

export const aiReconcileBody = z.object({ companyId }).strict();

export const parseBankStatementBody = z
  .object({
    text: z.string().max(500_000),
    companyId: companyId.optional(),
  })
  .strict();

export const cfoAdviceBody = z
  .object({
    companyId,
    question: z.string().min(1).max(4000),
    // Client-supplied figures are ignored by the handler (R05-09); the key is still accepted.
    context: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

// One item of a batch categorize request: the fields the handler reads (description for the
// classifier, prompt and stored row; merchant and amount for the stored row; currency for the
// prompt). description is required because transaction_classifications.description is NOT NULL.
// Other keys (id, date, ...) are stripped.
const batchCategorizeItem = z.object({
  description: z.string().trim().min(1).max(500),
  merchant: z.string().max(500).nullish(),
  amount: z.union([
    z.number().finite(),
    z
      .string()
      .trim()
      .max(32)
      .refine((v) => v !== "" && Number.isFinite(Number(v)), "amount must be numeric"),
  ]),
  currency: z.string().max(8).nullish(),
});

export const batchCategorizeBody = z
  .object({
    companyId,
    transactions: z.array(batchCategorizeItem).min(1).max(500),
  })
  .strict();

export const nlGatewayBody = z
  .object({
    companyId,
    message: z.string().min(1).max(4000),
    locale: z.string().max(16).optional(),
    // Client-supplied figures are ignored by the handler (R05-09); the key is still accepted.
    context: z.record(z.string(), z.unknown()).optional(),
  })
  .strict();

export const smartSuggestBody = z
  .object({
    companyId,
    context: z.record(z.string(), z.unknown()),
    fieldType: z.string().min(1).max(64),
    currentValue: z.string().max(1000).nullish(),
  })
  .strict();

const guid = z.string().guid();

// Transaction classification feedback (for ML learning).
export const classificationFeedbackBody = z
  .object({
    classificationId: guid,
    wasAccepted: z.boolean(),
    // null clears the column; undefined leaves it untouched.
    userSelectedAccountId: guid.nullable().optional(),
  })
  .strict();

// Hard caps protect the receipts table from oversized payloads and keep auto-post side effects
// bounded. `imagePath` is intentionally NOT accepted: the server derives a sanitized path itself
// from `imageData`, so a client-supplied path cannot traverse the filesystem.
export const autopilotProcessBody = z
  .object({
    companyId: guid,
    ocr: z.object({
      merchant: z.string().min(1).max(200),
      amount: z.number().finite().nonnegative().optional().default(0),
      vatAmount: z.number().finite().nonnegative().optional().default(0),
      total: z.number().finite().nonnegative(),
      currency: z.string().min(1).max(8).optional().default("AED"),
      date: z
        .string()
        .regex(/^\d{4}-\d{2}-\d{2}$/)
        .optional(),
      lineItems: z
        .array(z.object({ description: z.string().max(500).optional() }).passthrough())
        .max(200)
        .optional()
        .default([]),
      rawText: z.string().max(50_000).nullable().optional(),
      imageData: z.string().nullable().optional(),
    }),
  })
  .strict();

export const classifierConfigPatchBody = z
  .object({
    companyId: guid,
    mode: z.enum(["hybrid", "openai_only"]).optional(),
    // Floor at 0.5 so a user cannot disable the OpenAI fallback or the auto-failsafe with an
    // unreachable threshold; cap at 0.99 so `internalAccuracy < threshold` stays satisfiable.
    accuracyThreshold: z.number().min(0.5).max(0.99).optional(),
    autopilotEnabled: z.boolean().optional(),
    // Auto-posting mutates the books: stricter 0.8 floor than the general threshold.
    autopostThreshold: z.number().min(0.8).max(0.99).optional(),
  })
  .strict();

// POST /api/ask. `model` is normalised against the router allow-list inside the handler.
export const askBody = z
  .object({
    message: z.string().min(1, "Message is required").max(10000, "Message is too long"),
    companyId: guid.optional(),
    model: z.string().optional(),
    // Legacy clients still send a system prompt; it is accepted and ignored (R05-10).
    systemPrompt: z.unknown().optional(),
    tone: z.enum(TONE_PRESET_NAMES).optional().default("default"),
    stream: z.boolean().optional().default(false),
  })
  .strict();
