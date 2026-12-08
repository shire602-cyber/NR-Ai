// Per-task model routing (R05-21). Models are configurable through
// AI_MODEL_CATEGORIZE / AI_MODEL_OCR / AI_MODEL_ADVISORY / AI_MODEL_NL.
// The legacy AI_MODEL variable only applies to tasks without an explicit value,
// and the built-in defaults no longer include gpt-3.5-turbo.

export type AiTask = "categorize" | "ocr" | "advisory" | "nl";

export const AI_TASKS: readonly AiTask[] = ["categorize", "ocr", "advisory", "nl"] as const;

export const DEFAULT_MODELS: Record<AiTask, string> = {
  categorize: "gpt-4o-mini", // small, cheap, high-volume
  ocr: "gpt-4o", // vision
  advisory: "gpt-4o", // CFO advice, forecasting, anomaly narrative
  nl: "gpt-4o", // natural-language gateway / assistant
};

/** Claude defaults (used when the chat provider is Anthropic). Exact IDs, no date suffixes. */
export const DEFAULT_ANTHROPIC_MODELS: Record<AiTask, string> = {
  categorize: "claude-haiku-5-5",
  ocr: "claude-haiku-5-5",
  advisory: "claude-sonnet-5-5",
  nl: "claude-sonnet-5-5",
};

export const DEFAULT_ANTHROPIC_OCR_MODEL = DEFAULT_ANTHROPIC_MODELS.ocr;

/** OCR retry model: used once when the default OCR model's answer fails validation or is low-confidence. */
export const ANTHROPIC_OCR_ESCALATION_MODEL = "claude-sonnet-5-5";

/** Reasoning effort sent to Claude per task (output_config.effort). */
export const ANTHROPIC_EFFORT: Record<AiTask, "low" | "medium"> = {
  categorize: "low",
  ocr: "low",
  advisory: "medium",
  nl: "medium",
};

const TASK_ENV: Record<AiTask, string> = {
  categorize: "AI_MODEL_CATEGORIZE",
  ocr: "AI_MODEL_OCR",
  advisory: "AI_MODEL_ADVISORY",
  nl: "AI_MODEL_NL",
};

type EnvLike = Record<string, string | undefined>;

function clean(value: string | undefined): string | undefined {
  const v = value?.trim();
  return v ? v : undefined;
}

export type AiChatProvider = "openai" | "anthropic";

/** The env keys that decide the chat provider (a typed Env or a plain process.env both fit). */
type ProviderEnv = {
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  AI_PROVIDER?: string;
};

/** A usable OpenAI key: non-empty and not an Anthropic key pasted into OPENAI_API_KEY. */
function openAiKey(env: ProviderEnv): string | undefined {
  const key = clean(env.OPENAI_API_KEY);
  return key && !key.startsWith("sk-ant-") ? key : undefined;
}

/** A usable Anthropic key: ANTHROPIC_API_KEY, or an sk-ant- key pasted into OPENAI_API_KEY. */
function anthropicKey(env: ProviderEnv): string | undefined {
  const key = clean(env.ANTHROPIC_API_KEY);
  if (key) return key;
  const misplaced = clean(env.OPENAI_API_KEY);
  return misplaced?.startsWith("sk-ant-") ? misplaced : undefined;
}

/**
 * Provider for chat-style AI (categorize, advisory, nl, assistant), or null when neither key is
 * usable. AI_PROVIDER=anthropic|openai picks one when its key exists; otherwise an OpenAI key keeps
 * today's behaviour and an Anthropic key alone selects Claude.
 */
export function resolveAiChatProvider(env: ProviderEnv = process.env): AiChatProvider | null {
  const hasOpenAi = Boolean(openAiKey(env));
  const hasAnthropic = Boolean(anthropicKey(env));
  const preferred = clean(env.AI_PROVIDER)?.toLowerCase();
  if (preferred === "anthropic" && hasAnthropic) return "anthropic";
  if (preferred === "openai" && hasOpenAi) return "openai";
  if (hasOpenAi) return "openai";
  if (hasAnthropic) return "anthropic";
  return null;
}

/**
 * Resolve the chat model for a task. With the Anthropic provider the AI_MODEL_* values apply only
 * when they name a Claude model (a leftover gpt-* value is ignored); with OpenAI they apply as before.
 */
export function resolveModel(task: AiTask, env: EnvLike = process.env): string {
  const configured = clean(env[TASK_ENV[task]]) ?? clean(env.AI_MODEL);
  if (resolveAiChatProvider(env) === "anthropic") {
    const claudeTask = clean(env[TASK_ENV[task]]);
    if (claudeTask && /^claude/i.test(claudeTask)) return claudeTask;
    const legacy = clean(env.AI_MODEL);
    if (!claudeTask && legacy && /^claude/i.test(legacy)) return legacy;
    return DEFAULT_ANTHROPIC_MODELS[task];
  }
  return configured ?? DEFAULT_MODELS[task];
}

/**
 * Resolve the OCR/vision model for a provider. AI_MODEL_OCR applies to the provider
 * its name belongs to (claude-* -> Anthropic, anything else -> OpenAI).
 */
export function resolveOcrModel(
  provider: "anthropic" | "openai",
  env: EnvLike = process.env
): string {
  const configured = clean(env[TASK_ENV.ocr]);
  const isClaude = configured ? /^claude/i.test(configured) : false;
  if (provider === "anthropic") {
    return configured && isClaude ? configured : DEFAULT_ANTHROPIC_OCR_MODEL;
  }
  return configured && !isClaude ? configured : DEFAULT_MODELS.ocr;
}

/** Models a client may request on /api/ask (cost-controlled allow-list). */
export function allowedClientModels(env: EnvLike = process.env): string[] {
  if (resolveAiChatProvider(env) === "anthropic") {
    return Array.from(new Set([DEFAULT_ANTHROPIC_MODELS.categorize, resolveModel("nl", env)]));
  }
  return Array.from(new Set(["gpt-4o-mini", resolveModel("nl", env)]));
}

export function providerForModel(model: string): "anthropic" | "openai" {
  return /^claude/i.test(model) ? "anthropic" : "openai";
}
