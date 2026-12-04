import { createServer, type Server } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createApp } from "../../server/app";
import { pingDb } from "../../server/db";

vi.mock("../../server/db", () => ({
  pool: {},
  pingDb: vi.fn(),
  // T-451: the migration check is covered in t451-ready-migrations.test.ts; report "current" here.
  getLatestAppliedMigrationMillis: vi.fn(async () => ({
    ledger: true,
    latest: Number.MAX_SAFE_INTEGER,
  })),
}));
vi.mock("../../server/auth", () => ({}));
vi.mock("../../server/routes/admin-health.routes", () => ({
  createHealthHandler: () => vi.fn(),
}));
vi.mock("../../server/routes", () => ({ registerRoutes: vi.fn() }));

const servers: Server[] = [];

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.mocked(pingDb).mockReset();
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve())))
  );
});

async function listen(server: Server): Promise<string> {
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

/** Fake Upstash REST endpoint: answers PING with PONG, or fails with 503. */
async function fakeRedis(healthy: boolean): Promise<string> {
  return listen(
    createServer((req, res) => {
      req.resume();
      req.on("end", () => {
        if (!healthy) return res.writeHead(503).end();
        res.writeHead(200, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ result: "PONG" }));
      });
    })
  );
}

async function startApp(redisUrl?: string): Promise<string> {
  if (redisUrl) {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", redisUrl);
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "ready-test");
  } else {
    vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
    vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
    vi.stubEnv("REDIS_URL", "");
  }
  vi.mocked(pingDb).mockResolvedValue({ ok: true, latencyMs: 1 });
  const app = await createApp();
  return listen(createServer(app));
}

describe("/health/ready throttle store check", () => {
  it("returns 503 degraded when the throttle store is down, as the API fails closed", async () => {
    const base = await startApp(await fakeRedis(false));
    const api = await fetch(base + "/api/version");
    expect(api.status).toBe(503);
    const ready = await fetch(base + "/health/ready");
    expect(ready.status).toBe(503);
    const body = await ready.json();
    expect(body).toMatchObject({
      status: "degraded",
      checks: { database: "ok", throttle: "error" },
    });
    expect(JSON.stringify(body)).not.toMatch(/redis|ready-test|127\.0\.0\.1/i);
    expect((await fetch(base + "/health/live")).status).toBe(200);
  });

  it("returns 200 when the throttle store answers PING", async () => {
    const base = await startApp(await fakeRedis(true));
    const ready = await fetch(base + "/health/ready");
    expect(ready.status).toBe(200);
    expect(await ready.json()).toMatchObject({ status: "ok", checks: { throttle: "ok" } });
  });

  it("skips the check when no throttle store is configured", async () => {
    const base = await startApp();
    const ready = await fetch(base + "/health/ready");
    expect(ready.status).toBe(200);
    const body = (await ready.json()) as { checks: Record<string, unknown> };
    expect(body.checks).not.toHaveProperty("throttle");
  });
});
