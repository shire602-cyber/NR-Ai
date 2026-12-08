// The one factory for chat-style AI clients (categorize, advisory, nl, assistant). Returns an
// OpenAI SDK client, or an Anthropic-backed adapter with the same shape when Claude is the
// provider (see model-router resolveAiChatProvider). Callers wrap it in createMeteredOpenAI.

import type OpenAI from "openai";
import { getEnv, type Env } from "../../config/env";
import { createAnthropicClient } from "../ocr-provider-clients";
import { createAnthropicChatClient } from "./anthropic-chat-adapter";
import { resolveAiChatProvider, type AiChatProvider } from "./model-router";
import { createOpenAI, resolveOpenAiChatKey } from "./openai-client";

type ChatEnv = Pick<Env, "OPENAI_API_KEY" | "ANTHROPIC_API_KEY" | "AI_PROVIDER">;

/** True when some provider can serve chat-style AI features. */
export function isChatAiConfigured(env: ChatEnv = getEnv()): boolean {
  return resolveAiChatProvider(env) !== null;
}

export function createChatClient(
  env: ChatEnv = getEnv()
): { provider: AiChatProvider; client: OpenAI } | null {
  const provider = resolveAiChatProvider(env);
  if (provider === "openai") {
    const key = resolveOpenAiChatKey(env);
    return key ? { provider, client: createOpenAI(key) } : null;
  }
  if (provider === "anthropic") {
    const key = env.ANTHROPIC_API_KEY?.trim() || env.OPENAI_API_KEY?.trim();
    return key ? { provider, client: createAnthropicChatClient(createAnthropicClient(key)) } : null;
  }
  return null;
}
