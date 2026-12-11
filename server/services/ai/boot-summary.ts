import { resolveAiChatProvider } from "./model-router";
import { resolveOcrProviderKeys } from "../ocr-provider-clients";
import { isRedactionEnabled, isRedactionExplicitlyDisabled } from "./redact";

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
  const maskingLine = isRedactionExplicitlyDisabled(processEnv)
    ? "WARNING: AI prompt masking is DISABLED (AI_REDACT_PII=false): customer names, TRNs, IBANs, emails and phone numbers are sent to the AI provider in clear. Remove AI_REDACT_PII=false to re-enable (PDPL)."
    : `AI prompt masking: ${isRedactionEnabled(processEnv) ? "on" : "off"} (AI_REDACT_PII, default on)`;
  return [
    `AI chat features: ${chatProvider ? `on via ${chatProvider === "anthropic" ? "Anthropic" : "OpenAI"}` : "off"} (${chatProvider === "anthropic" ? "ANTHROPIC_API_KEY" : "OPENAI_API_KEY"})`,
    `AI OCR: ${ocrProviders.length ? `on via ${ocrProviders.join(" then ")}` : "off"}`,
    maskingLine,
  ];
}
