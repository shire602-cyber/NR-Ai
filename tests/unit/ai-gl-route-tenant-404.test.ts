// T-056: HANDLER-LEVEL ONLY. The central companyRolePolicy answers a non-member naming a company
// with 403 COMPANY_ACCESS_DENIED before these handlers run (tests/db/t056-ai-gl-tenant.test.ts);
// this test mounts the routes without it to pin the handlers' own 404 for RBAC-bypass callers.
import { describe, expect, it, vi } from "vitest";
import express from "express";

vi.mock("../../server/middleware/auth", () => ({
  authMiddleware: (req: any, _res: any, next: any) => {
    req.user = { id: "user-a", userType: "customer" };
    next();
  },
  requireCustomer: (_req: any, _res: any, next: any) => next(),
}));
const storage = vi.hoisted(() => ({ hasCompanyAccess: vi.fn(async () => false) }));
vi.mock("../../server/storage", () => ({ storage }));
vi.mock("../../server/db", () => ({ pool: { query: vi.fn(async () => ({ rows: [] })) } }));
const svc = vi.hoisted(() => ({
  scanAndClassifyTransactions: vi.fn(),
  autoPostHighConfidence: vi.fn(),
  processUserFeedback: vi.fn(),
  getAIGLStats: vi.fn(),
}));
vi.mock("../../server/services/autonomous-gl.service", () => svc);

import { registerAIGLRoutes } from "../../server/routes/ai-gl.routes";

const base = "/api/companies/22222222-2222-4222-8222-222222222222/ai-gl";
const cases: Array<[string, string, unknown]> = [
  ["GET", `${base}/queue`, undefined],
  ["POST", `${base}/queue/q1/accept`, {}],
  ["POST", `${base}/queue/q1/reject`, {}],
  ["POST", `${base}/queue/q1/correct`, { accountId: "33333333-3333-4333-8333-333333333333" }],
  ["POST", `${base}/scan`, {}],
  ["GET", `${base}/stats`, undefined],
];

describe("T-056 AI GL routes: a company the caller cannot access is a 404", () => {
  it.each(cases)("%s %s", async (method, path, body) => {
    const app = express();
    app.use(express.json());
    registerAIGLRoutes(app);
    const server = app.listen(0);
    try {
      const addr = server.address();
      if (typeof addr === "string" || !addr) throw new Error("no address");
      const res = await fetch(`http://127.0.0.1:${addr.port}${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      expect(res.status).toBe(404);
      expect((await res.json()).code).toBe("COMPANY_NOT_FOUND");
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
    expect(storage.hasCompanyAccess).toHaveBeenCalled();
    for (const fn of Object.values(svc)) expect(fn).not.toHaveBeenCalled();
  });
});
