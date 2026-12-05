import { afterEach, describe, expect, it, vi } from "vitest";
import { aiBootSummaryLines } from "../../server/services/ai/boot-summary";

const env = {} as Parameters<typeof aiBootSummaryLines>[0];

describe("aiBootSummaryLines (T-539)", () => {
  afterEach(() => vi.unstubAllEnvs());

  it.each([
    [undefined, "off"],
    ["true", "on"],
    ["false", "off"],
  ])("AI_REDACT_PII=%s reports masking %s", (value, state) => {
    if (value === undefined) delete process.env.AI_REDACT_PII;
    else vi.stubEnv("AI_REDACT_PII", value);
    const lines = aiBootSummaryLines(env);
    expect(lines).toContain(`AI prompt masking: ${state} (AI_REDACT_PII)`);
    expect(lines[0]).toBe("AI chat features: off (OPENAI_API_KEY)");
    expect(lines[1]).toBe("AI OCR: off");
  });
});
