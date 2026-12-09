import express from "express";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { signupLimiterConfig } from "../../server/middleware/security";
import { buildLimiter } from "../../server/middleware/rateLimit";

// T-521: successful registrations count against a per-IP cap. A stub handler stands in
// for the real route; the limiter is built from the same config security.ts mounts.
describe("T-521 signup cap", () => {
  let server: http.Server;
  let base: string;

  beforeAll(async () => {
    const app = express();
    app.set("trust proxy", true);
    app.use("/api/auth/", buildLimiter("signup-test", signupLimiterConfig()));
    app.post("/api/auth/register", (_req, res) => res.status(200).json({ ok: true }));
    app.post("/api/auth/login", (_req, res) => res.status(200).json({ ok: true }));
    server = http.createServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise((r) => server.close(r)));

  const post = (path: string, ip: string) =>
    fetch(base + path, { method: "POST", headers: { "x-forwarded-for": ip } });

  it("429s the 11th successful register from one IP; other IPs and routes pass", async () => {
    for (let i = 0; i < 10; i++) {
      expect((await post("/api/auth/register", "203.0.113.5")).status).toBe(200);
    }
    const blocked = await post("/api/auth/register", "203.0.113.5");
    expect(blocked.status).toBe(429);
    const body = await blocked.json();
    expect(body.code).toBe("RATE_LIMITED");
    expect(body.messageKey).toBe("components.authErrors.authRateLimited");
    expect((await post("/api/auth/register", "203.0.113.6")).status).toBe(200);
    expect((await post("/api/auth/login", "203.0.113.5")).status).toBe(200);
  });
});
