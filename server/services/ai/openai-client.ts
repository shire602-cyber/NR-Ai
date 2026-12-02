import OpenAI from "openai";
import { getEnv } from "../../config/env";

/** At most one retry: a stalled provider must not hold a request or a scan for minutes. */
export const OPENAI_MAX_RETRIES = 1;

/** Per-request timeout from AI_REQUEST_TIMEOUT_MS (default 30s, hard-capped at 60s). */
export function getOpenAITimeoutMs(): number {
  const configured = getEnv().AI_REQUEST_TIMEOUT_MS;
  return Math.min(configured ?? 30_000, 60_000);
}

/**
 * The only place an OpenAI SDK client is constructed. The SDK defaults (10 minute timeout, 2
 * retries) would let one stalled call block an upload request or a sequential company scan.
 * Callers still wrap the result in createMeteredOpenAI where metering applies.
 */
export function createOpenAI(apiKey: string): OpenAI {
  return new OpenAI({ apiKey, timeout: getOpenAITimeoutMs(), maxRetries: OPENAI_MAX_RETRIES });
}
