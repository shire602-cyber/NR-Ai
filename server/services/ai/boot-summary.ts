import { resolveOpenAiChatKey } from "./openai-client";
import { resolveOcrProviderKeys } from "../ocr-provider-clients";
import { isRedactionEnabled } from "./redact";

type SummaryEnv = Parameters<typeof resolveOpenAiChatKey>[0] &
  Parameters<typeof resolveOcrProviderKeys>[0];

/**
 * Boot-log lines describing AI configuration. Provider names and on/off only,
 * never key values or prefixes. Masking state comes from isRedactionEnabled so
 * the log cannot drift from real behaviour.
 */
export function aiBootSummaryLines(
  env: SummaryEnv,
  processEnv: Record<string, string | undefined> = process.env
): string[] {
  const ocrKeys = resolveOcrProviderKeys(env);
  const ocrProviders = [
    ocrKeys.anthropicKey ? "Anthropic" : null,
    ocrKeys.openaiKey ? "OpenAI" : null,
  ].filter(Boolean);
  return [
    `AI chat features: ${resolveOpenAiChatKey(env) ? "on" : "off"} (OPENAI_API_KEY)`,
    `AI OCR: ${ocrProviders.length ? `on via ${ocrProviders.join(" then ")}` : "off"}`,
    `AI prompt masking: ${isRedactionEnabled(processEnv) ? "on" : "off"} (AI_REDACT_PII)`,
  ];
}
