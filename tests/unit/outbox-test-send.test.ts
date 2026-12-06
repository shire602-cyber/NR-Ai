import http from "node:http";
import type { AddressInfo } from "node:net";
import express from "express";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ provider: null as string | null }));
const enqueue = vi.hoisted(() => vi.fn());

vi.mock("../../server/db", () => ({
  pool: { query: vi.fn() },
  pingDb: vi.fn(),
  getPoolStats: () => ({}),
}));
vi.mock("../../server/middleware/auth", () => ({
  // The user comes from a test header; adminMiddleware mirrors the real gate.
  authMiddleware: (req: any, _res: any, next: any) => {
    const who = req.headers["x-test-user"];
    if (who) req.user = { id: String(who), isAdmin: who === "admin" };
    next();
  },
  adminMiddleware: (req: any, res: any, next: any) => {
    if (!req.user) return res.status(401).json({ code: "AUTH_REQUIRED" });
    if (!req.user.isAdmin) return res.status(403).json({ code: "ADMIN_REQUIRED" });
    next();
  },
  optionalAuthUser: vi.fn(),
}));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/routes/auth.routes", () => ({ ssoStatus: () => ({}) }));
vi.mock("../../server/services/audit.service", () => ({ recordAudit: vi.fn(async () => {}) }));
vi.mock("../../server/outbox/outbox", () => ({ enqueueEmail: enqueue }));
vi.mock("../../server/outbox/providers", () => ({ activeProviderName: () => state.provider }));

import { registerAdminHealthRoutes } from "../../server/routes/admin-health.routes";

let server: http.Server;
let base = "";

async function post(body: unknown, user?: string): Promise<{ status: number; json: any }> {
  const res = await fetch(`${base}/api/admin/email/test-send`, {
    method: "POST",
    headers: { "content-type": "application/json", ...(user ? { "x-test-user": user } : {}) },
    body: JSON.stringify(body),
  });
  return { status: res.status, json: await res.json() };
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  registerAdminHealthRoutes(app);
  server = app.listen(0);
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(() => {
  server.close();
});
beforeEach(() => {
  enqueue.mockReset();
  enqueue.mockResolvedValue({ id: "out-1", status: "queued" });
  state.provider = "smtp";
});

describe("POST /api/admin/email/test-send (T-542)", () => {
  it("refuses a non-admin and enqueues nothing", async () => {
    const r = await post({ to: "a@example.com" }, "someone");
    expect(r.status).toBe(403);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rejects an invalid address with 400", async () => {
    const r = await post({ to: "not-an-email" }, "admin");
    expect(r.status).toBe(400);
    expect(enqueue).not.toHaveBeenCalled();
  });

  it("rejects unknown fields", async () => {
    const r = await post({ to: "a@example.com", subject: "x" }, "admin");
    expect(r.status).toBe(400);
  });

  it("enqueues exactly one fixed message and reports the provider", async () => {
    const r = await post({ to: "a@example.com" }, "admin");
    expect(r.status).toBe(200);
    expect(r.json).toEqual({ outboxId: "out-1", provider: "smtp" });
    expect(enqueue).toHaveBeenCalledTimes(1);
    expect(enqueue.mock.calls[0][0]).toMatchObject({
      to: "a@example.com",
      subject: "Ticked email test",
    });
  });

  it("reports none when no provider is configured", async () => {
    state.provider = null;
    const r = await post({ to: "b@example.com" }, "admin");
    expect(r.json.provider).toBe("none");
  });

  it("limits each admin to 5 sends per hour", async () => {
    const results: number[] = [];
    for (let i = 0; i < 6; i++) results.push((await post({ to: "c@example.com" }, "admin")).status);
    expect(results.filter((s) => s === 200).length).toBeLessThanOrEqual(5);
    expect(results[5]).toBe(429);
  });
});
