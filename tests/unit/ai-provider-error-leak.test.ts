import express from "express";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const COMPANY = "11111111-1111-4111-8111-111111111111";
const LEAKY = "401 Incorrect API key sk-test-123 ... check your billing details";

const { assertAiQuota, recordAiUsage, anthropicCreate, openaiCreate } = vi.hoisted(() => ({
  assertAiQuota: vi.fn(),
  recordAiUsage: vi.fn(),
  anthropicCreate: vi.fn(),
  openaiCreate: vi.fn(),
}));
const { conversations, resolveBulkTargets, history, storeFailure } = vi.hoisted(() => ({
  conversations: [] as Array<Record<string, unknown>>,
  history: { rows: [] as Array<Record<string, unknown>> },
  storeFailure: { on: false },
  resolveBulkTargets: vi.fn(),
}));

vi.mock("../../server/middleware/auth", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/middleware/auth")>()),
  authMiddleware: (req: express.Request, _res: express.Response, next: express.NextFunction) => {
    req.user = { id: "user-1", userType: "customer" } as Express.User;
    next();
  },
  requireCustomer: (_req: express.Request, _res: express.Response, next: express.NextFunction) =>
    next(),
  requireCompanyAccess:
    () => (_req: express.Request, _res: express.Response, next: express.NextFunction) =>
      next(),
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
vi.mock("../../server/services/ai/usage-meter", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/services/ai/usage-meter")>()),
  assertAiQuota,
  recordAiUsage,
}));
vi.mock("../../server/db", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/db")>()),
  pool: { query: vi.fn(async () => ({ rows: [] })) },
}));
vi.mock("../../server/services/ai/grounding", async () => {
  const actual = await vi.importActual<typeof import("../../server/services/ai/grounding")>(
    "../../server/services/ai/grounding"
  );
  return {
    ...actual,
    buildGroundedContext: vi.fn(async () => ({
      companyName: "Acme LLC",
      period: { start: "2026-01-01", end: "2026-11-15" },
      figures: [],
      missing: [],
      insufficientData: true,
    })),
  };
});
vi.mock("../../server/services/local-ocr.service", () => ({
  extractReceiptWithLocalOcr: vi.fn(async () => {
    throw new Error("local OCR unavailable in test");
  }),
}));
vi.mock("../../server/storage", () => ({
  storage: {
    hasCompanyAccess: vi.fn(async () => true),
    getCompaniesByUserId: vi.fn(async () => [{ id: COMPANY }]),
    getCompany: vi.fn(async () => ({ id: COMPANY, name: "Acme LLC", trnVatNumber: null })),
    getCapturedReceipt: vi.fn(async () => undefined),
    getAiConversationsByUserId: vi.fn(async () => history.rows),
    createAiConversation: vi.fn(async (c: Record<string, unknown>) => {
      if (storeFailure.on) throw new Error("db down: connection string postgres://secret");
      conversations.push(c);
      return { id: `conv-${conversations.length}`, ...c };
    }),
  },
}));

import { startOcrDeadline } from "../../server/http/ocr-deadline";
import { registerAIRoutes } from "../../server/routes/ai.routes";
import { registerFirmBulkRoutes } from "../../server/routes/firm-bulk.routes";
import { registerOCRRoutes } from "../../server/routes/ocr.routes";
import {
  AiNotConfiguredError,
  AiQuotaExceededError,
  publicAiError,
} from "../../server/services/ai/usage-meter";

function providerError() {
  return Object.assign(new Error(LEAKY), { status: 401, code: "invalid_api_key" });
}

const PNG = (() => {
  const sig = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const chunk = (type: string, data: Buffer) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(8, 0);
  ihdr.writeUInt32BE(8, 4);
  return Buffer.concat([sig, chunk("IHDR", ihdr), chunk("IEND", Buffer.alloc(0))]);
})();
const PNG_URL = `data:image/png;base64,${PNG.toString("base64")}`;

async function post(app: express.Express, path: string, body: unknown) {
  const server = app.listen(0);
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") throw new Error("no address");
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", connection: "close" },
      body: JSON.stringify(body),
    });
    return { status: res.status, text: await res.text() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function expectNoLeak(text: string) {
  expect(text).not.toMatch(/sk-|billing|incorrect api key|openai|anthropic/i);
}

function askApp(openaiClient: unknown) {
  const app = express();
  app.use(express.json());
  registerAIRoutes(app, { openaiClient: openaiClient as never });
  return app;
}

beforeEach(() => {
  conversations.length = 0;
  history.rows = [];
  storeFailure.on = false;
  assertAiQuota.mockReset();
  recordAiUsage.mockReset();
  anthropicCreate.mockReset().mockRejectedValue(providerError());
  openaiCreate.mockReset().mockRejectedValue(providerError());
});
afterEach(() => vi.restoreAllMocks());

describe("T-244 provider error text never reaches customers", () => {
  const client = () => ({ chat: { completions: { create: openaiCreate } } });

  it("POST /api/ask (non-stream) answers 502 AI_PROVIDER_UNAVAILABLE", async () => {
    const res = await post(askApp(client()), "/api/ask", { message: "hello", stream: false });
    expect(res.status).toBe(502);
    expect(JSON.parse(res.text)).toMatchObject({ code: "AI_PROVIDER_UNAVAILABLE" });
    expectNoLeak(res.text);
  });

  it("POST /api/ask (stream) sends a generic SSE frame and stores generic text", async () => {
    const res = await post(askApp(client()), "/api/ask", { message: "hello", stream: true });
    expect(res.status).toBe(200);
    expect(res.text).toContain("AI_PROVIDER_UNAVAILABLE");
    expectNoLeak(res.text);
    expect(conversations).toHaveLength(1);
    expectNoLeak(JSON.stringify(conversations));
  });

  it("keeps a quota error at 429 AI_QUOTA_EXCEEDED", async () => {
    openaiCreate.mockRejectedValue(
      new AiQuotaExceededError("Monthly AI usage limit reached", {
        tokens: 1,
        costUsd: 1,
        tokenCap: 1,
        costCapUsd: null,
      })
    );
    const res = await post(askApp(client()), "/api/ask", {
      message: "hello",
      stream: false,
      companyId: COMPANY,
    });
    expect(res.status).toBe(429);
    expect(JSON.parse(res.text)).toMatchObject({ code: "AI_QUOTA_EXCEEDED" });
  });

  it("POST /api/ocr/process answers a generic 502 without a provider name", async () => {
    const app = express();
    app.use(express.json({ limit: "3mb" }));
    registerOCRRoutes(app, {
      anthropic: { messages: { create: anthropicCreate } } as never,
      openai: { chat: { completions: { create: openaiCreate } } } as never,
    });
    const res = await post(app, "/api/ocr/process", { imageData: PNG_URL });
    expect(res.status).toBe(502);
    expect(JSON.parse(res.text)).toMatchObject({ code: "AI_PROVIDER_UNAVAILABLE" });
    expectNoLeak(res.text);
  });

  it("bulk OCR results[].error is generic", async () => {
    resolveBulkTargets.mockResolvedValue([COMPANY]);
    const app = express();
    app.use(startOcrDeadline);
    app.use(express.json());
    registerFirmBulkRoutes(app);
    const res = await post(app, "/api/firm/bulk/ocr", {
      items: [{ companyId: COMPANY, imageData: PNG_URL, filename: "a.png" }],
    });
    expect(res.status).toBe(200);
    const body = JSON.parse(res.text);
    expect(body.results[0]).toMatchObject({ success: false, code: "AI_PROVIDER_UNAVAILABLE" });
    expectNoLeak(res.text);
  });

  it("POST /api/ai/nl-gateway turns a provider 401 into a generic 502, never a 401", async () => {
    const res = await post(askApp(client()), "/api/ai/nl-gateway", {
      companyId: COMPANY,
      message: "hello",
    });
    expect(res.status).toBe(502);
    expect(JSON.parse(res.text)).toMatchObject({ code: "AI_PROVIDER_UNAVAILABLE" });
    expectNoLeak(res.text);
  });

  it("answers 503 with provider-neutral text when AI is not configured", async () => {
    const res = await post(askApp(null), "/api/ask", { message: "hello", stream: false });
    expect(res.status).toBe(503);
    expect(JSON.parse(res.text)).toMatchObject({ code: "AI_NOT_CONFIGURED" });
    expect(res.text).not.toMatch(/_API_KEY|openai|anthropic/i);
    expect(publicAiError(new AiNotConfiguredError("set OPENAI_API_KEY")).message).not.toMatch(
      /_API_KEY|openai/i
    );
  });

  it("bulk OCR keeps a stable code for an unsupported image type", async () => {
    resolveBulkTargets.mockResolvedValue([COMPANY]);
    const app = express();
    app.use(startOcrDeadline);
    app.use(express.json());
    registerFirmBulkRoutes(app);
    const res = await post(app, "/api/firm/bulk/ocr", {
      items: [{ companyId: COMPANY, imageData: "data:application/zip;base64,AAAA" }],
    });
    expect(JSON.parse(res.text).results[0]).toMatchObject({
      success: false,
      code: "BULK_OCR_INVALID_IMAGE",
    });
    expect(anthropicCreate).not.toHaveBeenCalled();
  });

  it("a failed history write does not fail a successful non-stream answer", async () => {
    openaiCreate.mockResolvedValue({
      choices: [{ message: { content: "Hi there" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
    storeFailure.on = true;
    const res = await post(askApp(client()), "/api/ask", { message: "hello", stream: false });
    expect(res.status).toBe(200);
    expect(JSON.parse(res.text).response).toBe("Hi there");
    expect(res.text).not.toMatch(/postgres|secret/);
  });

  it("GET /api/ask/history masks raw provider text stored by older rows", async () => {
    history.rows = [
      { id: "1", prompt: "q", response: `Error: ${LEAKY}`, error: LEAKY },
      { id: "2", prompt: "q", response: "fine answer", error: null },
    ];
    const app = askApp(client());
    const server = app.listen(0);
    try {
      const addr = server.address();
      if (!addr || typeof addr === "string") throw new Error("no address");
      const res = await fetch(`http://127.0.0.1:${addr.port}/api/ask/history`);
      const text = await res.text();
      expectNoLeak(text);
      expect(JSON.parse(text)[1].response).toBe("fine answer");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});
