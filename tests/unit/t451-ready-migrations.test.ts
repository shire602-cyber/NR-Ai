import { readFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// T-451: /health/ready fails (503, checks.migrations "pending") when the Drizzle ledger is behind
// the journal. The ledger query and the journal read are mocked; tests/db covers the real migrator.
const { warn } = vi.hoisted(() => ({ warn: vi.fn() }));

vi.mock("../../server/config/logger", () => ({
  createLogger: () => ({ warn, info: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../server/db", () => ({
  pool: {},
  pingDb: vi.fn(),
  getLatestAppliedMigrationMillis: vi.fn(),
}));
vi.mock("../../server/auth", () => ({}));
vi.mock("../../server/routes/admin-health.routes", () => ({
  createHealthHandler: () => vi.fn(),
}));
vi.mock("../../server/routes", () => ({ registerRoutes: vi.fn() }));

import { createApp } from "../../server/app";
import { getLatestAppliedMigrationMillis, pingDb } from "../../server/db";
import {
  checkMigrationsApplied,
  resetMigrationReadinessForTests,
} from "../../server/migration-readiness";

const JOURNAL_LATEST = Math.max(
  ...(
    JSON.parse(
      readFileSync(join(__dirname, "..", "..", "migrations", "meta", "_journal.json"), "utf8")
    ) as { entries: Array<{ when: number }> }
  ).entries.map((e) => e.when)
);

const applied = vi.mocked(getLatestAppliedMigrationMillis);
const servers: Server[] = [];

beforeEach(() => {
  vi.stubEnv("UPSTASH_REDIS_REST_URL", "");
  vi.stubEnv("UPSTASH_REDIS_REST_TOKEN", "");
  vi.stubEnv("REDIS_URL", "");
  vi.mocked(pingDb).mockResolvedValue({ ok: true, latencyMs: 1 });
  resetMigrationReadinessForTests();
  warn.mockReset();
  applied.mockReset();
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  await Promise.all(
    servers.splice(0).map((s) => new Promise<void>((resolve) => s.close(() => resolve())))
  );
});

async function start(): Promise<string> {
  const server = createServer(await createApp());
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("T-451 /health/ready migration check", () => {
  it("returns 503 with checks.migrations pending when the ledger is behind the journal", async () => {
    applied.mockResolvedValue({ ledger: true, latest: JOURNAL_LATEST - 1 });
    const base = await start();
    const res = await fetch(base + "/health/ready");
    expect(res.status).toBe(503);
    const body = await res.json();
    expect(body).toMatchObject({ status: "degraded", checks: { migrations: "pending" } });
    expect(JSON.stringify(body)).not.toMatch(/\d{4}_|hash|tag|drizzle/i);
    expect((await fetch(base + "/health/live")).status).toBe(200);
  });

  it("treats an empty ledger as pending", async () => {
    applied.mockResolvedValue({ ledger: true, latest: null });
    const res = await fetch((await start()) + "/health/ready");
    expect(res.status).toBe(503);
  });

  it("returns 200 when the newest journal entry is applied", async () => {
    applied.mockResolvedValue({ ledger: true, latest: JOURNAL_LATEST });
    const res = await fetch((await start()) + "/health/ready");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", checks: { migrations: "ok" } });
  });

  it("fails open with one warning when the ledger table is missing", async () => {
    applied.mockResolvedValue({ ledger: false, latest: null });
    const base = await start();
    for (let i = 0; i < 2; i++) {
      const res = await fetch(base + "/health/ready");
      expect(res.status).toBe(200);
      const body = (await res.json()) as { checks: Record<string, unknown> };
      expect(body.checks).not.toHaveProperty("migrations");
    }
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("fails open when the ledger query throws", async () => {
    applied.mockRejectedValue(new Error("boom"));
    const res = await fetch((await start()) + "/health/ready");
    expect(res.status).toBe(200);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("is skipped by READY_SKIP_MIGRATION_CHECK=1 without touching the ledger", async () => {
    vi.stubEnv("READY_SKIP_MIGRATION_CHECK", "1");
    applied.mockResolvedValue({ ledger: true, latest: 0 });
    const res = await fetch((await start()) + "/health/ready");
    expect(res.status).toBe(200);
    expect(await res.json()).toMatchObject({ status: "ok", checks: { migrations: "skipped" } });
    expect(applied).not.toHaveBeenCalled();
  });

  it("does not check migrations when the database itself is down", async () => {
    vi.mocked(pingDb).mockResolvedValue({ ok: false, latencyMs: 1, error: "x" });
    const res = await fetch((await start()) + "/health/ready");
    expect(res.status).toBe(503);
    expect(applied).not.toHaveBeenCalled();
  });
});

describe("T-451 checkMigrationsApplied cache and journal handling", () => {
  it("queries the ledger at most once per 60 s", async () => {
    let t = 1_000_000;
    const getApplied = vi.fn(async () => ({ ledger: true, latest: 200 }));
    const deps = { readJournalLatest: () => 100, getApplied, now: () => t };
    expect(await checkMigrationsApplied(deps)).toBe("ok");
    t += 59_000;
    expect(await checkMigrationsApplied(deps)).toBe("ok");
    expect(getApplied).toHaveBeenCalledTimes(1);
    t += 2_000;
    expect(await checkMigrationsApplied(deps)).toBe("ok");
    expect(getApplied).toHaveBeenCalledTimes(2);
  });

  it("shares one query between concurrent callers", async () => {
    const getApplied = vi.fn(async () => ({ ledger: true, latest: 100 }));
    const deps = { readJournalLatest: () => 100, getApplied, now: () => 5 };
    const results = await Promise.all([1, 2, 3].map(() => checkMigrationsApplied(deps)));
    expect(results).toEqual(["ok", "ok", "ok"]);
    expect(getApplied).toHaveBeenCalledTimes(1);
  });

  it("fails open when the journal cannot be read", async () => {
    const getApplied = vi.fn(async () => ({ ledger: true, latest: 1 }));
    const deps = {
      readJournalLatest: () => {
        throw new Error("ENOENT");
      },
      getApplied,
      now: () => 1,
    };
    expect(await checkMigrationsApplied(deps)).toBe("unknown");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(getApplied).not.toHaveBeenCalled();
  });
});
