// T-052: HANDLER-LEVEL ONLY. The central companyRolePolicy answers a non-member naming a company
// with 404 "Company not found" before these handlers run (see tests/db/t052-ai-tenant-404.test.ts);
// this test mounts the routes without it to pin the handlers' own 404 for RBAC-bypass callers.
import { describe, expect, it, vi } from "vitest";
import express from "express";

const OTHER_COMPANY = "22222222-2222-4222-8222-222222222222";

vi.mock("../../server/middleware/auth", () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = { id: "user-a", email: "a@example.com", isAdmin: false, userType: "customer" };
    next();
  },
  requireCustomer: (_req: any, _res: any, next: any) => next(),
  requireCompanyAccess: () => (_req: any, _res: any, next: any) => next(),
}));
const storage = vi.hoisted(() => ({
  hasCompanyAccess: vi.fn(async () => false),
  getCompany: vi.fn(async () => ({ id: "x" })),
  getAiConversationsByUserAndCompany: vi.fn(),
  createAiConversation: vi.fn(),
  createClassifierAudit: vi.fn(),
}));
vi.mock("../../server/storage", () => ({ storage }));
vi.mock("../../server/db", () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));
const create = vi.hoisted(() => vi.fn());
const openaiClient = { chat: { completions: { create } } } as any;

import { registerAIRoutes } from "../../server/routes/ai.routes";

async function call(method: string, path: string, body?: unknown) {
  const app = express();
  app.use(express.json());
  registerAIRoutes(app, { openaiClient });
  const server = app.listen(0);
  try {
    const addr = server.address();
    if (typeof addr === "string" || !addr) throw new Error("no address");
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const ocr = { merchant: "Shop", total: 10 };
const cases: Array<[string, string, unknown]> = [
  ["POST", "/api/ai/autopilot/process", { companyId: OTHER_COMPANY, ocr }],
  ["PATCH", "/api/ai/classifier-config", { companyId: OTHER_COMPANY, mode: "hybrid" }],
  ["POST", "/api/ask", { companyId: OTHER_COMPANY, message: "hi" }],
  ["POST", "/api/ai/chat", { companyId: OTHER_COMPANY, message: "hi" }],
  ["GET", `/api/ask/history?companyId=${OTHER_COMPANY}`, undefined],
];

describe("T-052 AI routes: another tenant's company is a 404", () => {
  it.each(cases)("%s %s", async (method, path, body) => {
    const res = await call(method, path, body);
    expect(res.status).toBe(404);
    expect(res.body.code).toBe("COMPANY_NOT_FOUND");
    expect(storage.hasCompanyAccess).toHaveBeenCalled();
    expect(create).not.toHaveBeenCalled();
    expect(storage.createAiConversation).not.toHaveBeenCalled();
    expect(storage.getAiConversationsByUserAndCompany).not.toHaveBeenCalled();
  });
});
