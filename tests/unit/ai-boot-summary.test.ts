import { afterEach, describe, expect, it, vi } from "vitest";
import { aiBootSummaryLines } from "../../server/services/ai/boot-summary";

const env = {} as Parameters<typeof aiBootSummaryLines>[0];

describe("aiBootSummaryLines (T-539)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [undefined, "on"],
    ["true", "on"],
  ])("AI_REDACT_PII=%s reports masking %s", (value, state) => {
    vi.stubEnv("NODE_ENV", "development");
    if (value === undefined) delete process.env.AI_REDACT_PII;
    else vi.stubEnv("AI_REDACT_PII", value);
    const lines = aiBootSummaryLines(env);
    expect(lines).toContain(`AI prompt masking: ${state} (AI_REDACT_PII, default on)`);
    expect(lines[0]).toBe("AI chat features: off (OPENAI_API_KEY)");
    expect(lines[1]).toBe("AI OCR: off");
  });

  it("AI_REDACT_PII=false logs a prominent warning", () => {
    vi.stubEnv("NODE_ENV", "development");
    vi.stubEnv("AI_REDACT_PII", "false");
    const lines = aiBootSummaryLines(env);
    expect(lines[2]).toMatch(/^WARNING: AI prompt masking is DISABLED/);
  });
});
