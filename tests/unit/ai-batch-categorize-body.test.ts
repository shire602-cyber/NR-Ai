// T-676: batch categorize validates each item before the handler runs, so a malformed item
// (e.g. merchant-only) is a 400 and never reaches storage or the AI provider.
import { describe, expect, it, vi } from "vitest";
import express from "express";

const COMPANY = "11111111-1111-4111-8111-111111111111";

vi.mock("../../server/middleware/auth", () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = { id: "user-1", email: "u@example.com", isAdmin: false, userType: "customer" };
    next();
  },
  requireCustomer: (_req: any, _res: any, next: any) => next(),
  requireCompanyAccess: () => (_req: any, _res: any, next: any) => next(),
}));
const hasCompanyAccess = vi.hoisted(() => vi.fn(async () => false));
vi.mock("../../server/storage", () => ({ storage: { hasCompanyAccess } }));
vi.mock("../../server/db", () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));

import { registerAIRoutes } from "../../server/routes/ai.routes";
import { batchCategorizeBody } from "../../server/routes/ai/bodies";

async function post(body: unknown): Promise<{ status: number; body: any }> {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  registerAIRoutes(app, { openaiClient: null });
  const server = app.listen(0);
  try {
    const addr = server.address();
    if (typeof addr === "string" || !addr) throw new Error("no address");
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/ai/batch-categorize`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("T-676 batch categorize body validation", () => {
  const bad: Array<[string, unknown]> = [
    ["merchant-only item", [{ merchant: "Careem" }]],
    ["missing amount", [{ description: "Taxi" }]],
    ["empty description", [{ description: "  ", amount: 5 }]],
    ["non-numeric amount", [{ description: "Taxi", amount: "abc" }]],
    ["non-object item", ["Taxi"]],
    ["one bad item among good ones", [{ description: "Taxi", amount: 25 }, { merchant: "x" }]],
    ["empty array", []],
    ["over 500 items", Array.from({ length: 501 }, () => ({ description: "a", amount: 1 }))],
  ];

  for (const [name, transactions] of bad) {
    it(`400 before any company lookup or AI call: ${name}`, async () => {
      hasCompanyAccess.mockClear();
      const res = await post({ companyId: COMPANY, transactions });
      expect(res.status).toBe(400);
      expect(hasCompanyAccess).not.toHaveBeenCalled();
    });
  }

  it("a valid batch passes validation and reaches the handler", async () => {
    hasCompanyAccess.mockClear();
    const res = await post({
      companyId: COMPANY,
      transactions: [
        { description: "Taxi", amount: 25 },
        { description: "DEWA bill", merchant: "DEWA", amount: "310.50", currency: "AED" },
      ],
    });
    // Handler ran (company lookup happened); the mock denies access so it stops at 404.
    expect(res.status).toBe(404);
    expect(hasCompanyAccess).toHaveBeenCalledTimes(1);
  });

  it("strips unknown item keys and keeps accepted shapes", () => {
    const parsed = batchCategorizeBody.parse({
      companyId: COMPANY,
      transactions: [{ id: "x", date: "2026-01-01", description: "Taxi", amount: 25 }],
    });
    expect(parsed.transactions[0]).toEqual({ description: "Taxi", amount: 25 });
  });
});
