// Shared receipt/invoice extraction used by the interactive OCR route and the
// email-intake pipeline (R05-15, R05-16, R05-17, R05-21, R05-22).
//
// - models come from the per-task router (AI_MODEL_OCR)
// - Anthropic is called with forced tool-use, OpenAI with a strict JSON schema
// - output is zod-validated with one retry carrying validator feedback
// - sanity checks (subtotal + VAT ~ total, date window, ISO currency, TRN format)
// - every call is quota-checked and recorded in ai_usage_events
// - untrusted OCR text is passed inside delimited data blocks

import type Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";
import type {
  ChatCompletion,
  ChatCompletionContentPart,
  ChatCompletionMessageParam,
} from "openai/resources/chat/completions";
import { REVIEW_BAND_MIN, type ValidationIssue } from "../../../shared/receipt-confidence";
import { createLogger } from "../../config/logger";
import { formatProviderFailures, summarizeOcrProviderError } from "../ocr-provider-clients";
import { DATA_BLOCK_INSTRUCTION, wrapUserData } from "./data-blocks";
import { toAnthropicSchema } from "./anthropic-chat-adapter";
import {
  ANTHROPIC_EFFORT,
  ANTHROPIC_OCR_ESCALATION_MODEL,
  DEFAULT_ANTHROPIC_OCR_MODEL,
  resolveOcrModel,
} from "./model-router";
import { createRedactor, isRedactionEnabled, namesPresentInMessages, restoreDeep } from "./redact";
import {
  RECEIPT_JSON_SCHEMA,
  VALID_RECEIPT_CATEGORIES,
  normalizeModelConfidence,
  openAiReceiptResponseFormat,
  readPrintedAmount,
  receiptExtractionSchema,
  runStructured,
  sanityCheckReceipt,
  type ReceiptExtraction,
} from "./structured-output";
import {
  AiRedactionUnavailableError,
  assertAiQuota,
  recordAiUsage,
  type AiContext,
} from "./usage-meter";
import { errorCode, errorMessage, errorStatus } from "../../errors";

const log = createLogger("receipt-extraction");

export type ExtractionInput = (
  | { kind: "image"; base64: string; mediaType: string }
  | { kind: "text"; text: string }
) & {
  /** Extra field rules appended to the receipt prompt (e.g. BILL_EXTRACTION_ADDENDUM). */
  promptAddendum?: string;
};

export interface ExtractionClients {
  anthropic: Anthropic | null;
  openai: OpenAI | null;
}

export interface ExtractionOutcome {
  data: ReceiptExtraction;
  issues: ValidationIssue[];
  provider: "anthropic" | "openai";
  model: string;
  attempts: number;
}

export const RECEIPT_EXTRACTION_PROMPT = `You are an expert accountant specializing in UAE business receipt and invoice processing. Read the document carefully (English and/or Arabic, any layout) and extract ALL financial data with high precision by calling the provided tool / returning the JSON schema.

Field rules:
- merchant: the exact supplier name as printed (keep Arabic spelling if the name is Arabic).
- date: transaction date as YYYY-MM-DD. Day-first is normal in the UAE. Convert Arabic-Indic digits (٠١٢٣٤٥٦٧٨٩) and Hijri-looking prefixes carefully; if no date is printed use null.
- invoiceNumber: invoice / receipt / transaction number, or null.
- subtotal: amount BEFORE VAT, only if printed. vatPercentage: VAT rate as printed (5 for standard UAE supplies, 0 for zero-rated/exempt), or null if not printed. vatAmount: the VAT charged, only if printed (use 0 only when the document explicitly shows VAT of 0.00). total: the grand total INCLUDING VAT, as printed.
- Extract ONLY figures that are printed on the document. NEVER calculate, infer or back out a missing figure: if the subtotal or the VAT amount is not printed, return null for it, even when only a total is shown. Do not divide the total by 1.05 and do not add VAT to a subtotal. Our system reconciles and flags missing figures itself.
- currency: ISO 4217 code (AED unless clearly otherwise; "د.إ"/"درهم" = AED, "ر.س" = SAR).
- category: one of ${VALID_RECEIPT_CATEGORIES.join(", ")}.
- supplierTrn: the supplier's 15-digit UAE Tax Registration Number (labelled TRN / الرقم الضريبي) or null. Do not guess.
- isTaxInvoice: true only if the document is titled "Tax Invoice" / "فاتورة ضريبية". simplifiedInvoice: true if it is a simplified tax invoice.
- reverseChargeSuggested: true if the supplier is outside the UAE with no UAE VAT charged, or the document mentions reverse charge.
- lineItems: each item with description (keep the original language, bilingual text allowed), quantity, unitPrice, total.
- confidence: your honest 0..1 confidence in the extracted numbers; use a low value when the image is blurry, cropped or ambiguous. Never omit it.`;

type AnthropicImageType = "image/jpeg" | "image/png" | "image/gif" | "image/webp";
const ANTHROPIC_IMAGE_TYPES = new Set<string>([
  "image/jpeg",
  "image/png",
  "image/gif",
  "image/webp",
]);

function feedbackSuffix(feedback?: string): string {
  return feedback ? `\n\nCORRECTION NEEDED: ${feedback}` : "";
}

/** The base prompt plus an optional document-specific addendum (WQ2: supplier bills). */
function promptFor(input: ExtractionInput): string {
  return input.promptAddendum
    ? `${RECEIPT_EXTRACTION_PROMPT}\n\n${input.promptAddendum}`
    : RECEIPT_EXTRACTION_PROMPT;
}

async function callAnthropic(
  client: Anthropic,
  model: string,
  input: ExtractionInput,
  ctx: AiContext,
  feedback?: string,
  signal?: AbortSignal
): Promise<unknown> {
  const prompt =
    input.kind === "text"
      ? `${promptFor(input)}\n\n${DATA_BLOCK_INSTRUCTION}\n\nExtract receipt data from this OCR text:\n${wrapUserData("ocr_text", input.text)}${feedbackSuffix(feedback)}`
      : `${promptFor(input)}${feedbackSuffix(feedback)}`;

  const content: Anthropic.ContentBlockParam[] = [];
  if (input.kind === "image") {
    content.push(
      input.mediaType === "application/pdf"
        ? {
            type: "document",
            source: { type: "base64", media_type: "application/pdf", data: input.base64 },
          }
        : {
            type: "image",
            source: {
              type: "base64",
              media_type: (ANTHROPIC_IMAGE_TYPES.has(input.mediaType)
                ? input.mediaType
                : "image/jpeg") as AnthropicImageType,
              data: input.base64,
            },
          }
    );
  }
  content.push({ type: "text", text: prompt });

  const response: Anthropic.Message = await client.messages.create(
    {
      model,
      max_tokens: 1500,
      // Structured outputs (no forced tool_choice, no sampling parameters).
      output_config: {
        effort: ANTHROPIC_EFFORT.ocr,
        format: { type: "json_schema", schema: toAnthropicSchema(RECEIPT_JSON_SCHEMA) as never },
      },
      messages: [{ role: "user", content }],
    },
    signal ? { signal } : undefined
  );
  await recordAiUsage(ctx, "anthropic", model, {
    inputTokens: response?.usage?.input_tokens,
    outputTokens: response?.usage?.output_tokens,
  });
  // Check the stop reason before reading the content.
  if (response?.stop_reason === "refusal")
    throw new Error("Anthropic declined to read the document");
  if (response?.stop_reason === "max_tokens") throw new Error("Anthropic extraction was cut off");
  const blocks = response?.content ?? [];
  // No tools are sent, but recorded tool-use answers (eval fixtures) are still read.
  const toolUse = blocks.find((b): b is Anthropic.ToolUseBlock => b?.type === "tool_use");
  if (toolUse) return toolUse.input;
  const text = blocks.find((b): b is Anthropic.TextBlock => b?.type === "text");
  if (text) return text.text;
  throw new Error("Unexpected Anthropic response (no text block)");
}

async function callOpenAi(
  client: OpenAI,
  model: string,
  input: ExtractionInput,
  ctx: AiContext,
  feedback?: string,
  signal?: AbortSignal
): Promise<unknown> {
  const userContent: ChatCompletionContentPart[] = [];
  if (input.kind === "image") {
    userContent.push({
      type: "image_url",
      image_url: { url: `data:${input.mediaType};base64,${input.base64}`, detail: "high" },
    });
    userContent.push({
      type: "text",
      text: `Extract the receipt data.${feedbackSuffix(feedback)}`,
    });
  } else {
    userContent.push({
      type: "text",
      text: `Extract receipt data from this OCR text:\n${wrapUserData("ocr_text", input.text)}${feedbackSuffix(feedback)}`,
    });
  }
  const messages: ChatCompletionMessageParam[] = [
    { role: "system", content: `${promptFor(input)}\n\n${DATA_BLOCK_INSTRUCTION}` },
    { role: "user", content: userContent },
  ];

  let response: ChatCompletion;
  try {
    response = await client.chat.completions.create(
      {
        model,
        messages,
        response_format: openAiReceiptResponseFormat(),
        max_tokens: 1500,
        temperature: 0,
      },
      signal ? { signal } : undefined
    );
  } catch (err: unknown) {
    signal?.throwIfAborted();
    // Older models reject json_schema; degrade to json_object (still zod-validated).
    if (
      errorStatus(err) === 400 &&
      /response_format|json_schema/i.test(String(errorMessage(err)))
    ) {
      response = await client.chat.completions.create(
        {
          model,
          messages,
          response_format: { type: "json_object" },
          max_tokens: 1500,
          temperature: 0,
        },
        signal ? { signal } : undefined
      );
    } else {
      throw err;
    }
  }
  await recordAiUsage(ctx, "openai", model, {
    inputTokens: response?.usage?.prompt_tokens,
    outputTokens: response?.usage?.completion_tokens,
  });
  const raw = response?.choices?.[0]?.message?.content;
  if (!raw) throw new Error("Empty OpenAI response");
  return raw;
}

/**
 * Extract structured receipt data. Throws AiQuotaExceededError (429) when over the monthly
 * cap, or an Error summarising every provider failure. Returns the validated data with any
 * remaining validation issues (e.g. an amount mismatch the retry could not fix).
 */
export async function extractReceipt(args: {
  clients: ExtractionClients;
  input: ExtractionInput;
  ctx: AiContext;
  today?: string;
  env?: Record<string, string | undefined>;
  signal?: AbortSignal;
}): Promise<ExtractionOutcome> {
  const { clients, ctx, signal } = args;
  await assertAiQuota(ctx.companyId);

  // Optional PII masking for text sent to external providers (images cannot be masked).
  let input = args.input;
  let redactor: ReturnType<typeof createRedactor> | null = null;
  if (input.kind === "text" && isRedactionEnabled(args.env)) {
    // T-418: the company's customer/vendor names (ctx.resolveRedactNames, scoped by companyId),
    // kept only when they occur in this text. A lookup failure refuses the call before any
    // provider is contacted.
    let names = ctx.redactNames ?? [];
    if (ctx.resolveRedactNames) {
      try {
        const loaded = await ctx.resolveRedactNames(ctx.companyId ?? null);
        names = namesPresentInMessages([...names, ...loaded], [{ content: input.text }]);
      } catch (err) {
        if (errorCode(err) === "COMPANY_REQUIRED") throw err;
        log.warn({ err: errorMessage(err) }, "AI redaction name lookup failed");
        throw new AiRedactionUnavailableError();
      }
    }
    redactor = createRedactor({ names });
    input = { ...input, kind: "text", text: redactor.redact(input.text) };
  }

  const failures: Array<{ provider: "Anthropic" | "OpenAI"; error: unknown }> = [];
  const isPdf = input.kind === "image" && input.mediaType === "application/pdf";

  const attempt = async (
    provider: "anthropic" | "openai",
    model: string,
    call: (feedback?: string) => Promise<unknown>
  ): Promise<ExtractionOutcome> => {
    const result = await runStructured({
      schema: receiptExtractionSchema,
      call: (feedback) => {
        signal?.throwIfAborted();
        // Feedback is built from restored values: re-mask it so no real value reaches the provider.
        return call(feedback && redactor ? redactor.redact(feedback) : feedback);
      },
      // Check the real (restored) values, not the placeholders the model saw.
      sanity: (d) =>
        sanityCheckReceipt(redactor ? restoreDeep(d, redactor) : d, { today: args.today }),
    });
    const data = redactor ? restoreDeep(result.data, redactor) : result.data;
    // A correction retry that turns an unprinted/zero VAT into a positive figure has computed it,
    // not read it: force review (VAT_DERIVED) so it can never auto-post an input-VAT claim.
    const issues = [...result.issues];
    // Compare with the RAW first model answer (before schema validation): when the first answer
    // was unparseable or failed the schema, nothing it said counts as a printed VAT figure.
    const rawFirst = result.firstRaw as { vatAmount?: unknown } | null | undefined;
    const firstVat = readPrintedAmount(rawFirst?.vatAmount) ?? 0;
    const finalVat = readPrintedAmount(data.vatAmount) ?? 0;
    if (result.attempts > 1 && finalVat > 0 && Math.abs(firstVat - finalVat) > 0.005) {
      issues.push({
        code: "VAT_DERIVED",
        severity: "warning",
        message: `The VAT amount (${data.vatAmount}) appeared only after a correction retry, so it may have been calculated rather than printed on the document. Check it against the receipt.`,
      });
    }
    return { data, issues, provider, model, attempts: result.attempts };
  };

  if (clients.anthropic) {
    const model = resolveOcrModel("anthropic", args.env);
    const run = (m: string) =>
      attempt("anthropic", m, (fb) =>
        callAnthropic(clients.anthropic!, m, input, { ...ctx, task: "ocr" }, fb, signal)
      );
    // The default (cheap) model gets one escalation to Sonnet when its answer fails validation or
    // is low-confidence. An explicit AI_MODEL_OCR choice is respected as is.
    const escalate = model === DEFAULT_ANTHROPIC_OCR_MODEL;
    try {
      let outcome: ExtractionOutcome | null = null;
      let firstError: unknown;
      try {
        outcome = await run(model);
      } catch (err) {
        signal?.throwIfAborted();
        if (errorCode(err) === "AI_QUOTA_EXCEEDED" || !escalate) throw err;
        firstError = err;
      }
      const weak =
        !outcome ||
        outcome.issues.some((i) => i.severity === "error") ||
        normalizeModelConfidence(outcome.data.confidence) < REVIEW_BAND_MIN;
      if (outcome && !(escalate && weak)) return outcome;
      try {
        const better = await run(ANTHROPIC_OCR_ESCALATION_MODEL);
        const errorCount = (o: ExtractionOutcome) =>
          o.issues.filter((i) => i.severity === "error").length;
        return outcome && errorCount(outcome) < errorCount(better) ? outcome : better;
      } catch (err) {
        signal?.throwIfAborted();
        if (errorCode(err) === "AI_QUOTA_EXCEEDED") throw err;
        if (outcome) return outcome;
        throw firstError ?? err;
      }
    } catch (err) {
      signal?.throwIfAborted();
      if (errorCode(err) === "AI_QUOTA_EXCEEDED") throw err;
      failures.push({ provider: "Anthropic", error: err });
      if (clients.openai && !isPdf) {
        log.warn(
          { err: summarizeOcrProviderError(err) },
          "Anthropic extraction failed; trying OpenAI"
        );
      }
    }
  }

  if (clients.openai && !isPdf) {
    const model = resolveOcrModel("openai", args.env);
    try {
      return await attempt("openai", model, (fb) =>
        callOpenAi(clients.openai!, model, input, { ...ctx, task: "ocr" }, fb, signal)
      );
    } catch (err) {
      signal?.throwIfAborted();
      if (errorCode(err) === "AI_QUOTA_EXCEEDED") throw err;
      failures.push({ provider: "OpenAI", error: err });
    }
  }

  if (failures.length === 0) {
    throw new Error(
      isPdf ? "PDF extraction needs an Anthropic key" : "No extraction client available"
    );
  }
  throw new Error(
    failures.length === 1 && failures[0].provider === "Anthropic" && !clients.openai
      ? summarizeOcrProviderError(failures[0].error)
      : formatProviderFailures(failures)
  );
}
