// Anthropic adapter for the chat-style AI features (categorize, advisory, nl, assistant).
//
// The features and the usage meter speak the OpenAI chat.completions shape. When Claude is the
// provider this adapter takes that shape ({system/user messages, json mode or json schema, max
// tokens, optional stream}) and calls the official SDK's messages API, returning a completion in
// the same shape, so no feature is rewritten and metering, redaction, quota and caching keep
// working unchanged.
//
// Current-API rules for these models: no temperature/top_p/top_k, no assistant prefill, no
// budget_tokens, no forced tool_choice. JSON output uses structured outputs
// (`output_config.format`) for a schema, or an instruction for plain JSON mode. Effort comes from
// the task. stop_reason is checked before the content is read.

import type Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";
import { ANTHROPIC_EFFORT, DEFAULT_ANTHROPIC_MODELS, type AiTask } from "./model-router";

type AnyRecord = Record<string, unknown>;

const DEFAULT_MAX_TOKENS = 4096;
export const HAIKU_MAX_TOKENS_FLOOR = 4096;
export const MAX_TOKENS_FLOOR = 8192;
const JSON_MODE_INSTRUCTION =
  "Respond with a single valid JSON object and nothing else: no prose before or after it and no code fences.";

export type AnthropicChatClient = OpenAI & { forTask(task: AiTask): AnthropicChatClient };

function textOfContent(content: unknown): string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  return content
    .map((part) => {
      const p = part as AnyRecord;
      return p?.type === "text" && typeof p.text === "string" ? p.text : "";
    })
    .filter(Boolean)
    .join("\n");
}

type ImageMedia = "image/jpeg" | "image/png" | "image/gif" | "image/webp";

function toBlocks(content: unknown): Anthropic.ContentBlockParam[] | string {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const blocks: Anthropic.ContentBlockParam[] = [];
  for (const raw of content) {
    const part = raw as AnyRecord;
    if (part?.type === "text" && typeof part.text === "string") {
      blocks.push({ type: "text", text: part.text });
    } else if (part?.type === "image_url") {
      const url = String((part.image_url as AnyRecord | undefined)?.url ?? "");
      const m = url.match(/^data:([^;]+);base64,(.+)$/s);
      if (!m) throw new Error("Claude chat adapter only accepts base64 data URL images");
      if (m[1] === "application/pdf") {
        blocks.push({
          type: "document",
          source: { type: "base64", media_type: "application/pdf", data: m[2] },
        });
      } else {
        blocks.push({
          type: "image",
          source: { type: "base64", media_type: m[1] as ImageMedia, data: m[2] },
        });
      }
    }
  }
  return blocks;
}

/**
 * Structured outputs reject some JSON-schema keywords (numeric bounds) and read nullable types as
 * anyOf; rewrite the OpenAI-style schema accordingly.
 */
export function toAnthropicSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(toAnthropicSchema);
  if (!schema || typeof schema !== "object") return schema;
  const src = schema as AnyRecord;
  const out: AnyRecord = {};
  for (const [key, value] of Object.entries(src)) {
    if (["minimum", "maximum", "minLength", "maxLength", "minItems", "maxItems"].includes(key)) {
      continue;
    }
    out[key] = toAnthropicSchema(value);
  }
  if (Array.isArray(src.type)) {
    const types = (src.type as string[]).filter((t) => t !== "null");
    if (types.length !== src.type.length) {
      delete out.type;
      const { enum: enumValues, ...rest } = out;
      const base: AnyRecord = { type: types[0], ...(enumValues ? { enum: enumValues } : {}) };
      return { ...rest, anyOf: [base, { type: "null" }] };
    }
  }
  return out;
}

/** Pull the JSON object out of a model answer (code fences or surrounding prose tolerated). */
export function normalizeJsonText(text: string): string {
  const trimmed = text.trim();
  try {
    JSON.parse(trimmed);
    return trimmed;
  } catch {
    // fall through to extraction
  }
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/);
  const candidate = fenced ? fenced[1].trim() : trimmed;
  const start = candidate.indexOf("{");
  const end = candidate.lastIndexOf("}");
  if (start >= 0 && end > start) {
    const slice = candidate.slice(start, end + 1);
    try {
      JSON.parse(slice);
      return slice;
    } catch {
      return text;
    }
  }
  return text;
}

type Built = {
  params: Anthropic.MessageCreateParamsNonStreaming;
  jsonMode: boolean;
};

export function buildAnthropicRequest(openaiParams: AnyRecord, task: AiTask | undefined): Built {
  const requested = typeof openaiParams.model === "string" ? openaiParams.model : "";
  // A non-Claude name (a stale gpt-* value) never reaches Anthropic.
  const model = /^claude/i.test(requested)
    ? requested
    : DEFAULT_ANTHROPIC_MODELS[task ?? "categorize"];

  const systemParts: string[] = [];
  const messages: Anthropic.MessageParam[] = [];
  for (const raw of (openaiParams.messages as AnyRecord[] | undefined) ?? []) {
    const role = raw.role;
    if (role === "system" || role === "developer") {
      const text = textOfContent(raw.content);
      if (text) systemParts.push(text);
    } else if (role === "user" || role === "assistant") {
      const content = toBlocks(raw.content);
      if (typeof content === "string" ? content === "" : content.length === 0) continue;
      messages.push({ role, content });
    } else {
      throw new Error(`Claude chat adapter does not support message role "${String(role)}"`);
    }
  }

  const format = openaiParams.response_format as AnyRecord | undefined;
  const jsonMode = format?.type === "json_object";
  if (jsonMode) systemParts.push(JSON_MODE_INSTRUCTION);

  const outputConfig: Anthropic.OutputConfig = { effort: ANTHROPIC_EFFORT[task ?? "categorize"] };
  if (format?.type === "json_schema") {
    const js = format.json_schema as AnyRecord | undefined;
    outputConfig.format = {
      type: "json_schema",
      schema: toAnthropicSchema(js?.schema) as Record<string, unknown>,
    };
  }

  const requestedMax =
    (typeof openaiParams.max_tokens === "number" ? openaiParams.max_tokens : undefined) ??
    (typeof openaiParams.max_completion_tokens === "number"
      ? openaiParams.max_completion_tokens
      : undefined) ??
    DEFAULT_MAX_TOKENS;
  // Thinking tokens count against max_tokens on Claude, and callers pass small values tuned for
  // non-thinking OpenAI models. Floor it so an answer is not cut off before any text; billing
  // counts only generated tokens, so the floor costs nothing extra.
  const maxTokens = Math.max(
    requestedMax,
    /haiku/i.test(model) ? HAIKU_MAX_TOKENS_FLOOR : MAX_TOKENS_FLOOR
  );

  const params: Anthropic.MessageCreateParamsNonStreaming = {
    model,
    max_tokens: maxTokens,
    messages,
    output_config: outputConfig,
    ...(systemParts.length ? { system: systemParts.join("\n\n") } : {}),
  };
  return { params, jsonMode };
}

const FINISH: Record<string, "stop" | "length" | "content_filter"> = {
  end_turn: "stop",
  stop_sequence: "stop",
  tool_use: "stop",
  pause_turn: "stop",
  max_tokens: "length",
  refusal: "content_filter",
};

function usageOf(u: Partial<Anthropic.Usage> | undefined) {
  const input =
    (u?.input_tokens ?? 0) +
    (u?.cache_creation_input_tokens ?? 0) +
    (u?.cache_read_input_tokens ?? 0);
  const output = u?.output_tokens ?? 0;
  return { prompt_tokens: input, completion_tokens: output, total_tokens: input + output };
}

function toCompletion(message: Anthropic.Message, jsonMode: boolean): AnyRecord {
  const stop = message.stop_reason ?? "end_turn";
  // Check the stop reason before the content: a refusal carries no usable answer.
  const refused = stop === "refusal";
  let text = refused
    ? ""
    : (message.content ?? [])
        .filter((b): b is Anthropic.TextBlock => b?.type === "text")
        .map((b) => b.text)
        .join("");
  if (jsonMode && stop !== "max_tokens") text = normalizeJsonText(text);
  return {
    id: message.id,
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model: message.model,
    choices: [
      {
        index: 0,
        finish_reason: FINISH[stop] ?? "stop",
        logprobs: null,
        message: {
          role: "assistant",
          content: refused ? null : text,
          refusal: refused ? "The model declined to answer." : null,
        },
      },
    ],
    usage: usageOf(message.usage),
  };
}

async function* toChunks(
  stream: AsyncIterable<Anthropic.MessageStreamEvent>,
  model: string
): AsyncGenerator<AnyRecord> {
  let id = "";
  let inputUsage: Partial<Anthropic.Usage> | undefined;
  let outputTokens = 0;
  let stopReason: string | null = null;
  const base = () => ({
    id,
    object: "chat.completion.chunk",
    created: Math.floor(Date.now() / 1000),
    model,
  });
  for await (const event of stream) {
    if (event.type === "message_start") {
      id = event.message.id;
      inputUsage = event.message.usage;
      outputTokens = event.message.usage?.output_tokens ?? 0;
    } else if (event.type === "content_block_delta" && event.delta.type === "text_delta") {
      yield {
        ...base(),
        choices: [{ index: 0, delta: { content: event.delta.text }, finish_reason: null }],
      };
    } else if (event.type === "message_delta") {
      stopReason = event.delta.stop_reason ?? stopReason;
      outputTokens = event.usage?.output_tokens ?? outputTokens;
    }
  }
  const usage = usageOf({ ...inputUsage, output_tokens: outputTokens });
  yield {
    ...base(),
    choices: [{ index: 0, delta: {}, finish_reason: FINISH[stopReason ?? "end_turn"] ?? "stop" }],
    usage,
  };
}

/**
 * An OpenAI-shaped client backed by Anthropic. `forTask(task)` returns a client that applies the
 * task's effort level (the usage meter calls it with the metered task).
 */
export function createAnthropicChatClient(
  anthropic: Anthropic,
  task?: AiTask
): AnthropicChatClient {
  async function create(params: AnyRecord, options?: { signal?: AbortSignal }): Promise<unknown> {
    const { params: request, jsonMode } = buildAnthropicRequest(params, task);
    const requestOptions = options?.signal ? { signal: options.signal } : undefined;
    if (params.stream) {
      const stream = await anthropic.messages.create({ ...request, stream: true }, requestOptions);
      return toChunks(stream, request.model);
    }
    const message = await anthropic.messages.create(request, requestOptions);
    return toCompletion(message, jsonMode);
  }
  return {
    chat: { completions: { create } },
    forTask: (next: AiTask) => createAnthropicChatClient(anthropic, next),
  } as unknown as AnthropicChatClient;
}

export function isAnthropicChatClient(client: unknown): client is AnthropicChatClient {
  return typeof (client as { forTask?: unknown })?.forTask === "function";
}
