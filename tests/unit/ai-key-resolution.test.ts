import { describe, expect, it } from "vitest";
import { resolveOpenAiChatKey } from "../../server/services/ai/openai-client";
import { resolveOcrProviderKeys } from "../../server/services/ocr-provider-clients";

describe("resolveOpenAiChatKey (T-513)", () => {
  it("returns null when no key is set", () => {
    expect(resolveOpenAiChatKey({})).toBeNull();
    expect(resolveOpenAiChatKey({ OPENAI_API_KEY: "" })).toBeNull();
    expect(resolveOpenAiChatKey({ OPENAI_API_KEY: "   " })).toBeNull();
  });

  it("returns an OpenAI key unchanged", () => {
    expect(resolveOpenAiChatKey({ OPENAI_API_KEY: "sk-proj-abc123" })).toBe("sk-proj-abc123");
  });

  it("treats an Anthropic key in OPENAI_API_KEY as not configured", () => {
    expect(resolveOpenAiChatKey({ OPENAI_API_KEY: "sk-ant-api03-xyz" })).toBeNull();
    expect(resolveOpenAiChatKey({ OPENAI_API_KEY: "  sk-ant-api03-xyz  " })).toBeNull();
  });

  it("trims surrounding whitespace", () => {
    expect(resolveOpenAiChatKey({ OPENAI_API_KEY: "  sk-proj-abc123\n" })).toBe("sk-proj-abc123");
  });

  it("leaves OCR remapping of a misplaced Anthropic key intact", () => {
    const keys = resolveOcrProviderKeys({ OPENAI_API_KEY: "sk-ant-api03-xyz" });
    expect(keys.anthropicKey).toBe("sk-ant-api03-xyz");
    expect(keys.openaiKey).toBeUndefined();
  });
});
