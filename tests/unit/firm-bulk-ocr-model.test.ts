import { afterEach, describe, expect, it, vi } from "vitest";
import type Anthropic from "@anthropic-ai/sdk";
import type OpenAI from "openai";

const { recordAiUsage } = vi.hoisted(() => ({ recordAiUsage: vi.fn() }));

vi.mock("../../server/services/ai/usage-meter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/ai/usage-meter")>()),
  recordAiUsage,
}));

import { runOCR } from "../../server/routes/firm-bulk.routes";

const JSON_TEXT = JSON.stringify({ merchant: "Shop", date: "2026-01-02", subtotal: 10 });
const DATA_URL = "data:image/png;base64,AAAA";
const ctx = { companyId: "c", userId: "u" } as never;

function anthropicClient() {
  const create = vi.fn(async () => ({
    content: [{ type: "text", text: JSON_TEXT }],
    usage: { input_tokens: 1, output_tokens: 2 },
  }));
  return { create, client: { messages: { create } } as unknown as Anthropic };
}

function openaiClient() {
  const create = vi.fn(async () => ({
    choices: [{ message: { content: JSON_TEXT } }],
    usage: { prompt_tokens: 1, completion_tokens: 2 },
  }));
  return { create, client: { chat: { completions: { create } } } as unknown as OpenAI };
}

afterEach(() => {
  vi.unstubAllEnvs();
  recordAiUsage.mockReset();
});

describe("firm bulk OCR model resolution", () => {
  it("uses the defaults when AI_MODEL_OCR is unset", async () => {
    vi.stubEnv("AI_MODEL_OCR", "");
    const a = anthropicClient();
    await runOCR(DATA_URL, a.client, null, new AbortController().signal, ctx);
    expect(a.create.mock.calls[0][0]).toMatchObject({ model: "claude-sonnet-4-6" });
    expect(recordAiUsage).toHaveBeenCalledWith(ctx, "anthropic", "claude-sonnet-4-6", {
      inputTokens: 1,
      outputTokens: 2,
    });

    recordAiUsage.mockReset();
    const o = openaiClient();
    await runOCR(DATA_URL, null, o.client, new AbortController().signal, ctx);
    expect(o.create.mock.calls[0][0]).toMatchObject({ model: "gpt-4o" });
    expect(recordAiUsage).toHaveBeenCalledWith(ctx, "openai", "gpt-4o", expect.any(Object));
  });

  it("uses a configured non-Claude AI_MODEL_OCR for OpenAI", async () => {
    vi.stubEnv("AI_MODEL_OCR", "gpt-x");
    const o = openaiClient();
    await runOCR(DATA_URL, null, o.client, new AbortController().signal, ctx);
    expect(o.create.mock.calls[0][0]).toMatchObject({ model: "gpt-x" });
    expect(recordAiUsage).toHaveBeenCalledWith(ctx, "openai", "gpt-x", expect.any(Object));
  });

  it("uses a configured Claude AI_MODEL_OCR for Anthropic", async () => {
    vi.stubEnv("AI_MODEL_OCR", "claude-x");
    const a = anthropicClient();
    await runOCR(DATA_URL, a.client, null, new AbortController().signal, ctx);
    expect(a.create.mock.calls[0][0]).toMatchObject({ model: "claude-x" });
    expect(recordAiUsage).toHaveBeenCalledWith(ctx, "anthropic", "claude-x", expect.any(Object));
  });
});
