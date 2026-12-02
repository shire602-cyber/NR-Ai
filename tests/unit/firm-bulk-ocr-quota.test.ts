import express from "express";
import { afterEach, describe, expect, it, vi } from "vitest";

const CAPPED = "11111111-1111-4111-8111-111111111111";
const FREE = "22222222-2222-4222-8222-222222222222";
const { anthropicCreate, openaiCreate, getCapturedReceipt, resolveBulkTargets } = vi.hoisted(
  () => ({
    anthropicCreate: vi.fn(),
    openaiCreate: vi.fn(),
    getCapturedReceipt: vi.fn(),
    resolveBulkTargets: vi.fn(),
  })
);
const { assertAiQuota, recordAiUsage } = vi.hoisted(() => ({
  assertAiQuota: vi.fn(),
  recordAiUsage: vi.fn(),
}));

vi.mock("../../server/middleware/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/auth")>()),
  authMiddleware: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.user = { id: "user-1", userType: "customer" } as Express.User;
    next();
  },
}));
vi.mock("../../server/middleware/rbac", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/rbac")>()),
  firmContextOf: vi.fn(),
  requireFirmAccess:
    () => (_req: express.Request, _res: express.Response, next: express.NextFunction) =>
      next(),
  requireFirmPermission:
    () => (_req: express.Request, _res: express.Response, next: express.NextFunction) =>
      next(),
}));
vi.mock("../../server/services/firm/bulk.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/firm/bulk.service")>()),
  resolveBulkTargets,
}));
vi.mock("../../server/services/ocr-provider-clients", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/ocr-provider-clients")>()),
  createOcrClients: () => ({
    anthropic: { messages: { create: anthropicCreate } },
    openai: { chat: { completions: { create: openaiCreate } } },
  }),
}));
vi.mock("../../server/services/receipt-posting.service", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/receipt-posting.service")>()),
  resolveReceiptRate: async () => ({
    receiptCurrency: "AED",
    baseCurrency: "AED",
    rate: 1,
    source: null,
  }),
}));
vi.mock("../../server/services/ai/usage-meter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/ai/usage-meter")>()),
  assertAiQuota,
  recordAiUsage,
}));
vi.mock("../../server/storage", async () => ({
  storage: {
    getCapturedReceipt,
    createCapturedReceipt: (await import("../../server/storage/receipts")).ReceiptStorage.prototype
      .createCapturedReceipt,
  },
}));

import { db } from "../../server/db";
import { startOcrDeadline } from "../../server/http/ocr-deadline";
import { registerFirmBulkRoutes } from "../../server/routes/firm-bulk.routes";
import { AiQuotaExceededError } from "../../server/services/ai/usage-meter";

async function postBulk(items: unknown[]) {
  const app = express();
  app.use(startOcrDeadline);
  app.use(express.json());
  registerFirmBulkRoutes(app);
  const server = app.listen(0);
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no address");
    const response = await fetch(`http://127.0.0.1:${addr.port}/api/firm/bulk/ocr`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify({ items }),
    });
    return { status: response.status, body: await response.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const image = (n: number) => `data:image/png;base64,${Buffer.from([7, 7, n]).toString("base64")}`;
const ocrResponse = {
  content: [{ type: "text", text: '{"merchant":"Shop","subtotal":50}' }],
  usage: { input_tokens: 120, output_tokens: 30 },
};

function stubReceiptSave() {
  const insert = vi.fn(() => ({
    values: () => ({ onConflictDoNothing: () => ({ returning: async () => [{ id: "rcpt-1" }] }) }),
  }));
  const select = () => ({ from: () => ({ where: async () => [] }) });
  const tx = { insert, select } as unknown as Parameters<Parameters<typeof db.transaction>[0]>[0];
  vi.spyOn(db, "transaction").mockImplementation((run) => run(tx));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.resetAllMocks();
});

describe("T-222 firm bulk OCR is metered and capped", () => {
  it("fails a capped company's item without a provider call and still processes the others", async () => {
    stubReceiptSave();
    resolveBulkTargets.mockResolvedValue([CAPPED, FREE]);
    getCapturedReceipt.mockResolvedValue(undefined);
    assertAiQuota.mockImplementation(async (companyId: string) => {
      if (companyId === CAPPED) {
        throw new AiQuotaExceededError("Monthly AI usage limit reached for this company", {
          tokens: 10,
          costUsd: 1,
          tokenCap: 10,
          costCapUsd: null,
        });
      }
    });
    anthropicCreate.mockResolvedValue(ocrResponse);

    const { status, body } = await postBulk([
      { companyId: CAPPED, imageData: image(1), filename: "a.png" },
      { companyId: FREE, imageData: image(2), filename: "b.png" },
    ]);

    expect(status).toBe(200);
    expect(body.results).toMatchObject([
      { companyId: CAPPED, success: false, code: "AI_QUOTA_EXCEEDED", status: 429 },
      { companyId: FREE, success: true, receiptId: "rcpt-1" },
    ]);
    expect(assertAiQuota.mock.calls.map((c) => c[0])).toEqual([CAPPED, FREE]);
    expect(anthropicCreate).toHaveBeenCalledTimes(1);
    expect(openaiCreate).not.toHaveBeenCalled();
    expect(recordAiUsage).toHaveBeenCalledTimes(1);
    expect(recordAiUsage).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: FREE, userId: "user-1", task: "ocr" }),
      "anthropic",
      "claude-sonnet-4-6",
      { inputTokens: 120, outputTokens: 30 }
    );
  });

  it("records OpenAI usage when Anthropic fails over", async () => {
    stubReceiptSave();
    resolveBulkTargets.mockResolvedValue([FREE]);
    getCapturedReceipt.mockResolvedValue(undefined);
    anthropicCreate.mockRejectedValue(new Error("anthropic down"));
    openaiCreate.mockResolvedValue({
      choices: [{ message: { content: '{"merchant":"Shop","subtotal":10}' } }],
      usage: { prompt_tokens: 200, completion_tokens: 40 },
    });

    const { body } = await postBulk([{ companyId: FREE, imageData: image(3) }]);

    expect(body.results).toMatchObject([{ success: true }]);
    expect(recordAiUsage).toHaveBeenCalledWith(
      expect.objectContaining({ companyId: FREE, task: "ocr" }),
      "openai",
      "gpt-4o",
      { inputTokens: 200, outputTokens: 40 }
    );
  });

  it("keeps the duplicate-upload cache free: no quota check and no provider call", async () => {
    resolveBulkTargets.mockResolvedValue([CAPPED]);
    getCapturedReceipt.mockResolvedValue({ id: "cached-1" });

    const { body } = await postBulk([{ companyId: CAPPED, imageData: image(4) }]);

    expect(body.results).toMatchObject([{ success: true, receiptId: "cached-1" }]);
    expect(assertAiQuota).not.toHaveBeenCalled();
    expect(anthropicCreate).not.toHaveBeenCalled();
    expect(recordAiUsage).not.toHaveBeenCalled();
  });
});
