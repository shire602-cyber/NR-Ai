// Shared AI route helpers: request schemas, logger and the handler context type.
// Split from ai.routes.ts (R20-09); shared by its route handler modules.
import type { AiTask } from "../../services/ai/model-router";
import type { MeteredOpenAI } from "../../services/ai/usage-meter";
import OpenAI from "openai";
import type { Request, Response } from "express";
import { AppError, ExternalServiceError } from "../../errors";
import { publicAiError } from "../../services/ai/usage-meter";
import { createLogger } from "../../config/logger";
import { z } from "zod";
import { zText, zUuid } from "../../../shared/validators/primitives";

export const manualBankTransactionBody = z
  .object({
    bankAccountId: zUuid,
    transactionDate: z.string().max(40),
    description: z.string().max(1000),
    amount: z.union([z.number(), z.string().max(40)]),
    reference: zText(200).nullable().optional(),
    balance: z
      .union([z.number(), z.string().max(40)])
      .nullable()
      .optional(),
    allowDuplicates: z.boolean().optional(),
  })
  .strict();

export type ManualBankTransactionBody = z.output<typeof manualBankTransactionBody>;

export const forecastCashflowBody = z
  .object({
    companyId: zUuid,
    forecastMonths: z.number().int().min(1).max(12).optional(),
    days: z.number().int().min(7).max(365).optional(),
  })
  .strict();

export const log = createLogger("ai");

// RFC 4122 UUID format guard — used before validating AI-returned IDs against
// tenant ownership, so we don't waste a DB round-trip on garbage strings.
export const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/**
 * Tracks whether the provider call of one request failed, so the catch block can tell a provider
 * failure (generic 502) from our own fault (fixed 500). Call `begin()` just before the provider
 * call and `end()` right after it returns; `failed` is true when the call threw.
 */
export class ProviderCallTracker {
  failed = false;
  begin(): void {
    this.failed = true;
  }
  end(): void {
    this.failed = false;
  }
}

/**
 * Customer-facing answer for a failed AI route. The raw error stays in the log only.
 * Quota / not-configured keep their own status; a failed provider call is a generic 502 (the
 * upstream status and text are never reused: a provider 401 would read as session expiry);
 * validation and our own written 4xx AppErrors keep their status; anything else is a fixed 500.
 */
export function sendAiError(res: Response, error: unknown, tracker?: { failed: boolean }): void {
  if (error instanceof z.ZodError) {
    res.status(400).json({ code: "VALIDATION_ERROR", message: "Invalid request" });
    return;
  }
  const publicError = publicAiError(error);
  if (publicError.code !== "AI_PROVIDER_UNAVAILABLE" || tracker?.failed) {
    res.status(publicError.status).json({
      message: publicError.message,
      code: publicError.code,
      ...(publicError.code === "AI_QUOTA_EXCEEDED" ? { usage: publicError.usage } : {}),
    });
    return;
  }
  if (error instanceof AppError && !(error instanceof ExternalServiceError)) {
    if (error.statusCode >= 400 && error.statusCode < 500) {
      res.status(error.statusCode).json({ code: error.code, message: error.message });
      return;
    }
  }
  res.status(500).json({ code: "INTERNAL_ERROR", message: "Something went wrong. Try again." });
}

/** Values registerAIRoutes closes over that AI handlers need (the metered client factory). */
export interface AiHandlerContext {
  openai: OpenAI | null;
  getAI: (req: Request, task: AiTask) => MeteredOpenAI;
}
