import { resolveAiChatProvider } from "./model-router";
import { resolveOcrProviderKeys } from "../ocr-provider-clients";
import { isRedactionEnabled } from "./redact";

type SummaryEnv = Parameters<typeof resolveAiChatProvider>[0] &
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
  const chatProvider = resolveAiChatProvider(env);
  const ocrKeys = resolveOcrProviderKeys(env);
  const ocrProviders = [
    ocrKeys.anthropicKey ? "Anthropic" : null,
    ocrKeys.openaiKey ? "OpenAI" : null,
  ].filter(Boolean);
  return [
    `AI chat features: ${chatProvider ? `on via ${chatProvider === "anthropic" ? "Anthropic" : "OpenAI"}` : "off"} (${chatProvider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"})`,
    `AI OCR: ${ocrProviders.length ? `on via ${ocrProviders.join(" then ")}` : "off"}`,
    `AI prompt masking: ${isRedactionEnabled(processEnv) ? "on" : "off"} (AI_REDACT_PII)`,
  ];
}
