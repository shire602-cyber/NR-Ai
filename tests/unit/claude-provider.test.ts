import { describe, expect, it, vi } from "vitest";
import {
  ANTHROPIC_OCR_ESCALATION_MODEL,
  DEFAULT_ANTHROPIC_MODELS,
  allowedClientModels,
  providerForModel,
  resolveAiChatProvider,
  resolveModel,
  resolveOcrModel,
} from "../../server/services/ai/model-router";
import {
  buildAnthropicRequest,
  createAnthropicChatClient,
  toAnthropicSchema,
} from "../../server/services/ai/anthropic-chat-adapter";
import {
  createMeteredOpenAI,
  estimateCostUsd,
  setUsageStore,
  type UsageEvent,
} from "../../server/services/ai/usage-meter";
import { extractReceipt } from "../../server/services/ai/receipt-extraction";
import { createChatClient } from "../../server/services/ai/chat-client";

// Built at runtime so no key-shaped literal sits in the source (secret scanners flag those).
const OPENAI = ["sk", "proj", "x".repeat(8)].join("-");
const ANTHROPIC = ["sk", "ant", "x".repeat(8)].join("-");

describe("chat provider selection", () => {
  it("keeps OpenAI when its key is usable", () => {
    expect(resolveAiChatProvider({ OPENAI_API_KEY: OPENAI })).toBe("openai");
    expect(resolveAiChatProvider({ OPENAI_API_KEY: OPENAI, ANTHROPIC_API_KEY: ANTHROPIC })).toBe(
      "openai"
    );
  });
  it("uses Claude when only an Anthropic key exists", () => {
    expect(resolveAiChatProvider({ ANTHROPIC_API_KEY: ANTHROPIC })).toBe("anthropic");
    expect(resolveAiChatProvider({ OPENAI_API_KEY: ANTHROPIC })).toBe("anthropic");
  });
  it("AI_PROVIDER picks one when both keys exist, and cannot pick a missing key", () => {
    const both = { OPENAI_API_KEY: OPENAI, ANTHROPIC_API_KEY: ANTHROPIC };
    expect(resolveAiChatProvider({ ...both, AI_PROVIDER: "anthropic" })).toBe("anthropic");
    expect(resolveAiChatProvider({ OPENAI_API_KEY: OPENAI, AI_PROVIDER: "anthropic" })).toBe(
      "openai"
    );
  });
  it("is null with no usable key", () => {
    expect(resolveAiChatProvider({})).toBeNull();
    expect(createChatClient({})).toBeNull();
  });
  it("createChatClient returns the Claude adapter for an Anthropic-only env", () => {
    const chat = createChatClient({ ANTHROPIC_API_KEY: ANTHROPIC });
    expect(chat?.provider).toBe("anthropic");
    expect(typeof (chat?.client as unknown as { forTask: unknown }).forTask).toBe("function");
  });
});

describe("Claude model defaults", () => {
  const env = { ANTHROPIC_API_KEY: ANTHROPIC };
  it("uses the per-task defaults", () => {
    expect(resolveModel("categorize", env)).toBe("claude-haiku-5-5");
    expect(resolveModel("ocr", env)).toBe("claude-haiku-5-5");
    expect(resolveModel("advisory", env)).toBe("claude-sonnet-5-5");
    expect(resolveModel("nl", env)).toBe("claude-sonnet-5-5");
    expect(resolveOcrModel("anthropic", {})).toBe("claude-haiku-5-5");
    expect(ANTHROPIC_OCR_ESCALATION_MODEL).toBe("claude-sonnet-5-5");
  });
  it("honours AI_MODEL_* only when the value is a Claude model", () => {
    expect(resolveModel("advisory", { ...env, AI_MODEL_ADVISORY: "claude-opus-5-5" })).toBe(
      "claude-opus-5-5"
    );
    expect(resolveModel("advisory", { ...env, AI_MODEL_ADVISORY: "gpt-4o" })).toBe(
      DEFAULT_ANTHROPIC_MODELS.advisory
    );
  });
  it("leaves OpenAI defaults alone", () => {
    expect(resolveModel("categorize", { OPENAI_API_KEY: OPENAI })).toBe("gpt-4o-mini");
    expect(resolveModel("nl", {})).toBe("gpt-4o");
  });
  it("/api/ask offers no gpt model with the Anthropic provider", () => {
    const allowed = allowedClientModels(env);
    expect(allowed).toEqual(["claude-haiku-5-5", "claude-sonnet-5-5"]);
    expect(allowed.some((m) => providerForModel(m) === "openai")).toBe(false);
    expect(allowedClientModels({ OPENAI_API_KEY: OPENAI })).toContain("gpt-4o-mini");
  });
});

describe("Claude pricing", () => {
  it("prices per 1M tokens", () => {
    expect(estimateCostUsd("claude-haiku-5-5", 1_000_000, 1_000_000)).toBeCloseTo(0.6, 6);
    expect(estimateCostUsd("claude-sonnet-5-5", 1_000_000, 1_000_000)).toBeCloseTo(12, 6);
    expect(estimateCostUsd("claude-opus-5-5", 1_000_000, 1_000_000)).toBeCloseTo(24, 6);
  });
});

function fakeAnthropic(message: Record<string, unknown>) {
  const create = vi.fn(async () => message);
  return { create, sdk: { messages: { create } } as never };
}

const okMessage = (text: string, extra: Record<string, unknown> = {}) => ({
  id: "msg_1",
  model: "claude-haiku-5-5",
  stop_reason: "end_turn",
  content: [{ type: "text", text }],
  usage: { input_tokens: 10, output_tokens: 5 },
  ...extra,
});

describe("Anthropic chat adapter request shape", () => {
  it("maps system, messages, max tokens and effort; drops sampling params", () => {
    const { params } = buildAnthropicRequest(
      {
        model: "claude-haiku-5-5",
        messages: [
          { role: "system", content: "Be brief." },
          { role: "user", content: "hi" },
        ],
        temperature: 0.2,
        top_p: 0.9,
        max_tokens: 300,
      },
      "categorize"
    );
    expect(params).toMatchObject({
      model: "claude-haiku-5-5",
      max_tokens: 4096,
      system: "Be brief.",
      messages: [{ role: "user", content: "hi" }],
      output_config: { effort: "low" },
    });
    for (const banned of ["temperature", "top_p", "top_k", "thinking", "tool_choice"]) {
      expect(params).not.toHaveProperty(banned);
    }
    expect(
      buildAnthropicRequest({ model: "claude-sonnet-5-5", messages: [] }, "nl").params
    ).toMatchObject({ output_config: { effort: "medium" } });
  });
  it("floors max_tokens: 4096 for Haiku, 8192 for Sonnet, never lowers a larger value", () => {
    const max = (model: string, max_tokens?: number) =>
      buildAnthropicRequest({ model, messages: [], max_tokens }, "nl").params.max_tokens;
    expect(max("claude-haiku-5-5", 200)).toBe(4096);
    expect(max("claude-sonnet-5-5", 800)).toBe(8192);
    expect(max("claude-sonnet-5-5", 20000)).toBe(20000);
    expect(max("claude-haiku-5-5")).toBe(4096);
  });
  it("never ends the messages with an assistant prefill for JSON mode", () => {
    const { params, jsonMode } = buildAnthropicRequest(
      {
        model: "claude-haiku-5-5",
        messages: [{ role: "user", content: "x" }],
        response_format: { type: "json_object" },
      },
      "categorize"
    );
    expect(jsonMode).toBe(true);
    expect(params.messages.at(-1)?.role).toBe("user");
    expect(String(params.system)).toContain("valid JSON object");
  });
  it("uses structured outputs for a json_schema format", () => {
    const { params } = buildAnthropicRequest(
      {
        model: "claude-haiku-5-5",
        messages: [{ role: "user", content: "x" }],
        response_format: {
          type: "json_schema",
          json_schema: {
            name: "n",
            schema: {
              type: "object",
              properties: { a: { type: ["string", "null"] }, c: { type: "number", minimum: 0 } },
            },
          },
        },
      },
      "categorize"
    );
    expect(params.output_config?.format).toEqual({
      type: "json_schema",
      schema: {
        type: "object",
        properties: { a: { anyOf: [{ type: "string" }, { type: "null" }] }, c: { type: "number" } },
      },
    });
    expect(toAnthropicSchema({ type: "string", enum: ["a"] })).toEqual({
      type: "string",
      enum: ["a"],
    });
  });
  it("sends images and PDFs as base64 blocks", () => {
    const { params } = buildAnthropicRequest(
      {
        model: "claude-haiku-5-5",
        messages: [
          {
            role: "user",
            content: [
              { type: "image_url", image_url: { url: "data:image/png;base64,AAAA" } },
              { type: "image_url", image_url: { url: "data:application/pdf;base64,BBBB" } },
              { type: "text", text: "read" },
            ],
          },
        ],
      },
      "ocr"
    );
    expect(params.messages[0].content).toEqual([
      { type: "image", source: { type: "base64", media_type: "image/png", data: "AAAA" } },
      {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: "BBBB" },
      },
      { type: "text", text: "read" },
    ]);
  });
  it("replaces a stale gpt model with the task default", () => {
    expect(buildAnthropicRequest({ model: "gpt-4o", messages: [] }, "advisory").params.model).toBe(
      "claude-sonnet-5-5"
    );
  });
});

describe("Anthropic chat adapter responses", () => {
  it("returns an OpenAI-shaped completion with usage", async () => {
    const { sdk, create } = fakeAnthropic(okMessage('```json\n{"a":1}\n```'));
    const client = createAnthropicChatClient(sdk, "categorize");
    const res = (await client.chat.completions.create(
      {
        model: "claude-haiku-5-5",
        messages: [{ role: "user", content: "x" }],
        response_format: { type: "json_object" },
      },
      { signal: new AbortController().signal }
    )) as {
      choices: Array<{ message: { content: string }; finish_reason: string }>;
      usage: unknown;
    };
    expect(res.choices[0].message.content).toBe('{"a":1}');
    expect(res.choices[0].finish_reason).toBe("stop");
    expect(res.usage).toEqual({ prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 });
    expect(create).toHaveBeenCalledTimes(1);
  });
  it("reports a refusal and a max_tokens stop without reading content", async () => {
    const refused = createAnthropicChatClient(
      fakeAnthropic(okMessage("secret", { stop_reason: "refusal" })).sdk
    );
    const r = (await refused.chat.completions.create({
      model: "claude-haiku-5-5",
      messages: [{ role: "user", content: "x" }],
    })) as {
      choices: Array<{ message: { content: unknown; refusal: unknown }; finish_reason: string }>;
    };
    expect(r.choices[0].finish_reason).toBe("content_filter");
    expect(r.choices[0].message.content).toBeNull();
    expect(r.choices[0].message.refusal).toBeTruthy();

    const cut = createAnthropicChatClient(
      fakeAnthropic(okMessage("partial", { stop_reason: "max_tokens" })).sdk
    );
    const c = (await cut.chat.completions.create({
      model: "claude-haiku-5-5",
      messages: [{ role: "user", content: "x" }],
    })) as { choices: Array<{ finish_reason: string }> };
    expect(c.choices[0].finish_reason).toBe("length");
  });
  it("streams text deltas then a final chunk with usage", async () => {
    async function* events() {
      yield {
        type: "message_start",
        message: { id: "m", usage: { input_tokens: 7, output_tokens: 0 } },
      };
      yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } };
      yield { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } };
      yield {
        type: "message_delta",
        delta: { stop_reason: "end_turn" },
        usage: { output_tokens: 4 },
      };
    }
    const create = vi.fn(async () => events());
    const client = createAnthropicChatClient({ messages: { create } } as never, "nl");
    const stream = (await client.chat.completions.create({
      model: "claude-sonnet-5-5",
      messages: [{ role: "user", content: "x" }],
      stream: true,
    })) as unknown as AsyncIterable<{
      choices: Array<{ delta: { content?: string }; finish_reason: string | null }>;
      usage?: unknown;
    }>;
    const chunks = [];
    for await (const c of stream) chunks.push(c);
    expect(chunks.map((c) => c.choices[0].delta.content ?? "").join("")).toBe("Hello");
    expect(chunks.at(-1)?.choices[0].finish_reason).toBe("stop");
    expect(chunks.at(-1)?.usage).toEqual({
      prompt_tokens: 7,
      completion_tokens: 4,
      total_tokens: 11,
    });
    expect((create.mock.calls[0] as unknown[])[0]).toMatchObject({ stream: true });
  });
});

describe("metering a Claude-backed client", () => {
  it("records provider anthropic, the task effort and Claude pricing", async () => {
    const events: UsageEvent[] = [];
    setUsageStore({
      insert: async (e) => void events.push(e),
      monthToDate: async () => ({ tokens: 0, costUsd: 0 }),
      getLimits: async () => null,
    });
    try {
      const { sdk, create } = fakeAnthropic(
        okMessage("{}", {
          model: "claude-sonnet-5-5",
          usage: { input_tokens: 1000, output_tokens: 500 },
        })
      );
      const metered = createMeteredOpenAI(createAnthropicChatClient(sdk), {
        companyId: "c1",
        task: "advisory",
      });
      await metered.chat.completions.create({
        model: "claude-sonnet-5-5",
        messages: [{ role: "user", content: "x" }],
      });
      expect((create.mock.calls[0] as unknown[])[0]).toMatchObject({
        output_config: { effort: "medium" },
      });
      expect(events[0]).toMatchObject({
        provider: "anthropic",
        model: "claude-sonnet-5-5",
        inputTokens: 1000,
        outputTokens: 500,
      });
      expect(events[0].costUsd).toBeCloseTo(0.007, 6);
    } finally {
      setUsageStore(null);
    }
  });
});

describe("OCR escalation", () => {
  const good = {
    merchant: "Shop",
    date: "2026-11-10",
    invoiceNumber: null,
    subtotal: 100,
    vatPercentage: 5,
    vatAmount: 5,
    total: 105,
    currency: "AED",
    category: "Meals",
    lineItems: [],
    supplierTrn: null,
    isTaxInvoice: null,
    simplifiedInvoice: null,
    reverseChargeSuggested: null,
    confidence: 0.95,
  };
  function client(answers: unknown[]) {
    const create = vi.fn(async () => ({
      stop_reason: "end_turn",
      content: [{ type: "text", text: JSON.stringify(answers.shift() ?? answers[0]) }],
      usage: { input_tokens: 1, output_tokens: 1 },
    }));
    return { create, sdk: { messages: { create } } as never };
  }
  const run = (sdk: never, env: Record<string, string> = {}) =>
    extractReceipt({
      clients: { anthropic: sdk, openai: null },
      input: { kind: "image", base64: "AAAA", mediaType: "image/png" },
      ctx: { task: "ocr" },
      today: "2026-12-01",
      env,
    });

  it("stays on Haiku when the answer is valid and confident", async () => {
    const c = client([good]);
    const out = await run(c.sdk);
    expect(out.model).toBe("claude-haiku-5-5");
    expect(c.create).toHaveBeenCalledTimes(1);
  });
  it("retries once with Sonnet when Haiku is low-confidence", async () => {
    const c = client([{ ...good, confidence: 0.3 }, good]);
    const out = await run(c.sdk);
    expect(out.model).toBe("claude-sonnet-5-5");
    const models = c.create.mock.calls.map((call) => (call as unknown[])[0] as { model: string });
    expect(models[0].model).toBe("claude-haiku-5-5");
    expect(models.at(-1)?.model).toBe("claude-sonnet-5-5");
  });
  it("does not escalate when AI_MODEL_OCR names another Claude model", async () => {
    const c = client([{ ...good, confidence: 0.3 }]);
    const out = await run(c.sdk, { AI_MODEL_OCR: "claude-opus-5-5" });
    expect(out.model).toBe("claude-opus-5-5");
    expect(
      c.create.mock.calls.every(
        (call) =>
          (call as unknown[])[0] &&
          ((call as unknown[])[0] as { model: string }).model === "claude-opus-5-5"
      )
    ).toBe(true);
  });
});
