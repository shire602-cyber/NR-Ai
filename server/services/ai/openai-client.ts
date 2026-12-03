import OpenAI from "openai";
import { getEnv } from "../../config/env";

/**
 * Single source of the AI SDK limits, shared by the OpenAI and Anthropic clients (the Anthropic
 * client is built in ocr-provider-clients.ts from these same numbers).
 * At most one retry: a stalled provider must not hold a request or a scan for minutes.
 */
export const AI_SDK_MAX_RETRIES = 1;
export const OPENAI_MAX_RETRIES = AI_SDK_MAX_RETRIES;

/** Per-request timeout from AI_REQUEST_TIMEOUT_MS (default 30s, hard-capped at 60s). */
export function getAiRequestTimeoutMs(): number {
  const configured = getEnv().AI_REQUEST_TIMEOUT_MS;
  return Math.min(configured ?? 30_000, 60_000);
}
export const getOpenAITimeoutMs = getAiRequestTimeoutMs;

/**
 * The only place an OpenAI SDK client is constructed (the Anthropic one lives in
 * ocr-provider-clients.ts and uses the same limits). The SDK defaults (10 minute timeout, 2
 * retries) would let one stalled call block an upload request or a sequential company scan.
 * Callers still wrap the result in createMeteredOpenAI where metering applies.
 */
export function createOpenAI(apiKey: string): OpenAI {
  return new OpenAI({ apiKey, timeout: getOpenAITimeoutMs(), maxRetries: OPENAI_MAX_RETRIES });
}
