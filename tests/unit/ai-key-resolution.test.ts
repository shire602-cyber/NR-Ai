import { describe, expect, it } from "vitest";
import { resolveOpenAiChatKey } from "../../server/services/ai/openai-client";
import { resolveOcrProviderKeys } from "../../server/services/ocr-provider-clients";

// Built at runtime so no key-shaped literal sits in the source (secret scanners flag those).
const FAKE_OPENAI = ["sk", "proj", "x".repeat(8)].join("-");
const FAKE_ANTHROPIC = ["sk", "ant", "x".repeat(8)].join("-");

describe("resolveOpenAiChatKey (T-513)", () => {
  it("returns null when no key is set", () => {
    expect(resolveOpenAiChatKey({})).toBeNull();
    expect(resolveOpenAiChatKey({ OPENAI_API_KEY: "" })).toBeNull();
    expect(resolveOpenAiChatKey({ OPENAI_API_KEY: "   " })).toBeNull();
  });

  it("returns an OpenAI key unchanged", () => {
    expect(resolveOpenAiChatKey({ OPENAI_API_KEY: FAKE_OPENAI })).toBe(FAKE_OPENAI);
  });

  it("treats an Anthropic key in OPENAI_API_KEY as not configured", () => {
    expect(resolveOpenAiChatKey({ OPENAI_API_KEY: FAKE_ANTHROPIC })).toBeNull();
    expect(resolveOpenAiChatKey({ OPENAI_API_KEY: `  ${FAKE_ANTHROPIC}  ` })).toBeNull();
  });

  it("trims surrounding whitespace", () => {
    expect(resolveOpenAiChatKey({ OPENAI_API_KEY: `  ${FAKE_OPENAI}\n` })).toBe(FAKE_OPENAI);
  });

  it("leaves OCR remapping of a misplaced Anthropic key intact", () => {
    const keys = resolveOcrProviderKeys({ OPENAI_API_KEY: FAKE_ANTHROPIC });
    expect(keys.anthropicKey).toBe(FAKE_ANTHROPIC);
    expect(keys.openaiKey).toBeUndefined();
  });
});
