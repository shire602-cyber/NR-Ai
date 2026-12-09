/** T-537: the scan route reports whether AI is switched on, so the client can say so. */
import { describe, expect, it, vi } from "vitest";
import express from "express";

vi.mock("../../server/middleware/auth", () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = { id: "user-1", userType: "customer" };
    next();
  },
  requireCustomer: (_req: any, _res: any, next: any) => next(),
}));
vi.mock("../../server/storage", () => ({
  storage: { hasCompanyAccess: vi.fn(async () => true) },
}));
vi.mock("../../server/db", () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));
const envState = vi.hoisted(() => ({ env: {} as { OPENAI_API_KEY?: string } }));
vi.mock("../../server/config/env", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../server/config/env")>()),
  getEnv: () => envState.env,
}));
vi.mock("../../server/services/autonomous-gl.service", () => ({
  scanAndClassifyTransactions: vi.fn(async () => ({
    scanned: 4,
    classified: 0,
    ruleMatched: 0,
    aiClassified: 0,
    stoppedEarly: false,
    remaining: 0,
  })),
  autoPostHighConfidence: vi.fn(async () => ({ posted: 0, errors: 0 })),
  processUserFeedback: vi.fn(),
  getAIGLStats: vi.fn(),
}));

import { registerAIGLRoutes } from "../../server/routes/ai-gl.routes";

async function postScan() {
  const app = express();
  app.use(express.json());
  registerAIGLRoutes(app);
  const server = app.listen(0);
  try {
    const addr = server.address();
    if (typeof addr === "string" || !addr) throw new Error("no address");
    const res = await fetch(`http://127.0.0.1:${addr.port}/api/companies/co-1/ai-gl/scan`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: "{}",
    });
    return { status: res.status, body: await res.json() };
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

describe("T-537 scan reports aiAvailable", () => {
  it("is false when no OpenAI key is configured", async () => {
    envState.env = {};
    const res = await postScan();
    expect(res.status).toBe(200);
    expect(res.body.scan.aiAvailable).toBe(false);
    expect(res.body.scan.scanned).toBe(4);
  });

  it("is true when a usable key is configured", async () => {
    envState.env = { OPENAI_API_KEY: ["test", "value"].join("-") };
    const res = await postScan();
    expect(res.body.scan.aiAvailable).toBe(true);
  });
});
