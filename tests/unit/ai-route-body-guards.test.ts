// T-027: the AI write routes that used to read req.body directly (classification feedback,
// receipt autopilot, classifier config, ask/chat) validate with strictBody: an unknown field
// or an oversized value is a 400 before any handler (or model call) runs.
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
const hasCompanyAccess = vi.hoisted(() => vi.fn(async () => true));
vi.mock("../../server/storage", () => ({ storage: { hasCompanyAccess } }));
vi.mock("../../server/db", () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));

import { registerAIRoutes } from "../../server/routes/ai.routes";

async function post(
  app: express.Express,
  path: string,
  body: unknown,
  method = "POST"
): Promise<{ status: number; body: any }> {
  const server = app.listen(0);
  try {
    const addr = server.address();
    if (typeof addr === "string" || !addr) throw new Error("no address");
    const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
      method,
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

function makeApp() {
  const app = express();
  app.use(express.json({ limit: "5mb" }));
  registerAIRoutes(app, { openaiClient: null });
  return app;
}

const ocr = { merchant: "Shop", total: 10 };

describe("T-027 AI write routes validate with strictBody", () => {
  const cases: Array<[string, string, string, any, any]> = [
    [
      "POST",
      "/api/ai/classification-feedback",
      "unknown field",
      { classificationId: COMPANY, wasAccepted: true, extra: 1 },
      { classificationId: COMPANY, wasAccepted: "yes" },
    ],
    [
      "POST",
      "/api/ai/autopilot/process",
      "unknown field",
      { companyId: COMPANY, ocr, isAdmin: true },
      { companyId: COMPANY, ocr: { merchant: "", total: 1 } },
    ],
    [
      "PATCH",
      "/api/ai/classifier-config",
      "unknown field",
      { companyId: COMPANY, mode: "hybrid", createdBy: "x" },
      { companyId: COMPANY, accuracyThreshold: 0.1 },
    ],
    [
      "POST",
      "/api/ask",
      "unknown field",
      { message: "hi", isAdmin: true },
      { message: "x".repeat(10001) },
    ],
    [
      "POST",
      "/api/ai/chat",
      "unknown field",
      { message: "hi", role: "system" },
      { message: "hi", stream: "yes" },
    ],
  ];

  for (const [method, path, label, extra, bad] of cases) {
    it(`${method} ${path} rejects an ${label}`, async () => {
      hasCompanyAccess.mockClear();
      const res = await post(makeApp(), path, extra, method);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
      expect(hasCompanyAccess).not.toHaveBeenCalled();
    });
    it(`${method} ${path} rejects an invalid or oversized value`, async () => {
      const res = await post(makeApp(), path, bad, method);
      expect(res.status).toBe(400);
      expect(res.body.code).toBe("VALIDATION_ERROR");
    });
  }

  it("/api/ask and the autopilot route sit behind the AI rate limiter", async () => {
    const app = makeApp();
    const seen = new Set<number>();
    for (let i = 0; i < 40; i++) {
      seen.add((await post(app, "/api/ai/autopilot/process", { companyId: COMPANY, ocr })).status);
    }
    expect(seen.has(429)).toBe(true);
  });
});
