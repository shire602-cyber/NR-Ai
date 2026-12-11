import { describe, expect, it, vi } from "vitest";

// Quota and usage recording hit the database; this test is about redaction round-trips only.
vi.mock("../../server/services/ai/usage-meter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/ai/usage-meter")>()),
  assertAiQuota: vi.fn(async () => undefined),
  recordAiUsage: vi.fn(async () => undefined),
}));

import { extractReceipt } from "../../server/services/ai/receipt-extraction";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const TRN = "100123456700003";

function fakeAnthropic(build: (prompt: string) => Record<string, unknown>) {
  const create = vi.fn(async (params: any) => {
    const prompt = JSON.stringify(params.messages);
    return {
      content: [{ type: "tool_use", name: "extract", input: build(prompt) }],
      usage: { input_tokens: 10, output_tokens: 5 },
    };
  });
  return { create, client: { messages: { create } } as any };
}

describe("T-292 receipt extraction restores every redacted field", () => {
  it("restores supplierTrn, merchant and line-item descriptions from placeholders", async () => {
    const { create, client } = fakeAnthropic((prompt) => {
      // The provider only ever sees placeholders.
      expect(prompt).not.toContain(TRN);
      expect(prompt).toContain("[TRN_1]");
      return {
        merchant: "Acme Trading",
        supplierTrn: "[TRN_1]",
        subtotal: 100,
        vatAmount: 5,
        total: 105,
        currency: "AED",
        lineItems: [
          { description: "Service for supplier [TRN_1]", quantity: 1, unitPrice: 100, total: 100 },
        ],
      };
    });

    const out = await extractReceipt({
      clients: { anthropic: client, openai: null },
      input: { kind: "text", text: `Acme Trading\nTRN ${TRN}\nTotal 105.00 AED` },
      ctx: { companyId: COMPANY, task: "ocr" },
      env: { AI_REDACT_PII: "true" },
    });

    expect(create).toHaveBeenCalled();
    expect(out.data.supplierTrn).toBe(TRN);
    expect(out.data.lineItems[0].description).toBe(`Service for supplier ${TRN}`);
    expect(JSON.stringify(out.data)).not.toMatch(/\[TRN_\d+\]/);
    // Sanity checks run on the restored value, so a valid real TRN raises no format issue.
    expect(out.issues.map((i) => i.code)).not.toContain("TRN_INVALID");
  });

  it("re-masks retry feedback so a restored real value never reaches the provider", async () => {
    const prompts: string[] = [];
    const { client } = fakeAnthropic((prompt) => {
      prompts.push(prompt);
      return {
        merchant: "Acme Trading",
        // First answer echoes the masked phone as the date; later answers are valid.
        date: prompts.length === 1 ? "[PHONE_1]" : "2026-11-29",
        total: 105,
        currency: "AED",
        lineItems: [],
      };
    });
    await extractReceipt({
      clients: { anthropic: client, openai: null },
      input: { kind: "text", text: "Acme Trading\nTel +971 50 123 4567\nTotal 105.00 AED" },
      ctx: { companyId: COMPANY, task: "ocr" },
      env: { AI_REDACT_PII: "true" },
    });
    expect(prompts.length).toBeGreaterThan(1);
    expect(prompts[1]).toContain("CORRECTION NEEDED");
    // The retry prompt is built from restored data: it must carry the placeholder, not the number.
    // The original text also carries [PHONE_1], so look only at the feedback after the marker.
    const feedback = prompts[1].slice(prompts[1].indexOf("CORRECTION NEEDED:"));
    expect(feedback).toContain("[PHONE_1]");
    expect(feedback).not.toContain("123 4567");
    for (const p of prompts) expect(p).not.toContain("123 4567");
  });

  it("leaves the result untouched when redaction is off", async () => {
    const { client } = fakeAnthropic(() => ({
      merchant: "Acme Trading",
      supplierTrn: "[TRN_1]",
      total: 105,
      currency: "AED",
      lineItems: [],
    }));
    const out = await extractReceipt({
      clients: { anthropic: client, openai: null },
      input: { kind: "text", text: `TRN ${TRN}` },
      ctx: { companyId: COMPANY, task: "ocr" },
      env: { AI_REDACT_PII: "false" },
    });
    expect(out.data.supplierTrn).toBe("[TRN_1]");
  });
});
