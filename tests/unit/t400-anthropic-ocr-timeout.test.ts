import { afterEach, describe, expect, it, vi } from "vitest";
import { AI_SDK_MAX_RETRIES, getAiRequestTimeoutMs } from "../../server/services/ai/openai-client";
import { createOcrClients } from "../../server/services/ocr-provider-clients";

describe("T-400: Anthropic OCR client limits", () => {
  it("uses the shared timeout and retry cap, not the SDK defaults", () => {
    const { anthropic } = createOcrClients({
      ANTHROPIC_API_KEY: "test-dummy",
      OPENAI_API_KEY: undefined,
    } as never);
    expect(anthropic).not.toBeNull();
    expect(anthropic!.timeout).toBe(getAiRequestTimeoutMs());
    expect(anthropic!.maxRetries).toBe(AI_SDK_MAX_RETRIES);
    expect(anthropic!.timeout).toBeLessThanOrEqual(60_000);
  });
});

describe("T-400: extractReceiptToOcr deadline", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.resetModules();
    vi.doUnmock("../../server/services/ai/receipt-extraction");
    vi.doUnmock("../../server/services/ocr-provider-clients");
  });

  it("returns null when the provider never responds", async () => {
    vi.doMock("../../server/services/ocr-provider-clients", async (orig) => ({
      ...(await orig<object>()),
      createOcrClients: () => ({ anthropic: {}, openai: null }),
    }));
    // A stalled provider: only settles when the caller's abort signal fires.
    vi.doMock("../../server/services/ai/receipt-extraction", async (orig) => ({
      ...(await orig<object>()),
      extractReceipt: ({ signal }: { signal?: AbortSignal }) =>
        new Promise((_, reject) => {
          signal?.addEventListener("abort", () => reject(signal.reason));
        }),
    }));
    const svc = await import("../../server/services/ocr-extraction.service");
    vi.useFakeTimers();
    const p = svc.extractReceiptToOcr({ content: Buffer.from("x"), mimeType: "image/png" });
    await vi.advanceTimersByTimeAsync(svc.EXTRACT_RECEIPT_TIMEOUT_MS + 1);
    await expect(p).resolves.toBeNull();
  });
});
