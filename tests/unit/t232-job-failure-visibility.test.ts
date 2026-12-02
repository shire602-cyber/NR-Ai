import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ viewer: null as null | { isAdmin: boolean } }));

vi.mock("../../server/services/monitoring", async (orig) => ({
  ...(await orig<typeof import("../../server/services/monitoring")>()),
  captureException: vi.fn(),
}));
vi.mock("../../server/db", () => ({
  pool: {
    query: vi.fn(async (sql: string) =>
      sql.includes("FILTER") ? { rows: [{ dead: 4, retrying: 2 }] } : { rows: [{ n: 0 }] }
    ),
  },
  pingDb: vi.fn(async () => ({ ok: true, latencyMs: 1 })),
  getPoolStats: () => ({}),
}));
vi.mock("../../server/middleware/auth", () => ({
  authMiddleware: vi.fn(),
  adminMiddleware: vi.fn(),
  optionalAuthUser: vi.fn(async () => state.viewer),
}));
vi.mock("../../server/storage", () => ({ storage: {} }));
vi.mock("../../server/routes/auth.routes", () => ({ ssoStatus: () => ({}) }));

import { captureException } from "../../server/services/monitoring";
import {
  countJobFailuresLast24h,
  registerJob,
  resetJobs,
  runJob,
} from "../../server/platform/job-registry";
import { createHealthHandler } from "../../server/routes/admin-health.routes";

beforeEach(() => {
  resetJobs();
  vi.mocked(captureException).mockClear();
});
afterEach(() => resetJobs());

function failingJob(name: string) {
  registerJob({
    name,
    cron: "* * * * *",
    run: () => {
      throw new Error("boom");
    },
  });
}

describe("T-232 job failures reach captureException", () => {
  it("a failing job is captured with its name", async () => {
    failingJob("t232.failing");
    expect(await runJob("t232.failing")).toBe("failed");
    expect(captureException).toHaveBeenCalledTimes(1);
    expect(vi.mocked(captureException).mock.calls[0][1]).toEqual({ jobName: "t232.failing" });
    expect(countJobFailuresLast24h()).toBe(1);
  });

  it("a succeeding job is not captured", async () => {
    registerJob({ name: "t232.ok", cron: "* * * * *", run: () => {} });
    expect(await runJob("t232.ok")).toBe("ok");
    expect(captureException).not.toHaveBeenCalled();
    expect(countJobFailuresLast24h()).toBe(0);
  });

  it("failures older than 24h are not counted", async () => {
    failingJob("t232.old");
    await runJob("t232.old");
    expect(countJobFailuresLast24h(Date.now() + 25 * 60 * 60 * 1000)).toBe(0);
  });
});

describe("T-232 admin health counts", () => {
  async function call(): Promise<any> {
    let body: any;
    const res: any = {
      status: () => res,
      json: (b: unknown) => {
        body = b;
      },
    };
    await createHealthHandler("test")({} as any, res);
    return body;
  }

  it("admin body has emailDead, emailRetrying and jobsFailed", async () => {
    state.viewer = { isAdmin: true };
    failingJob("t232.health");
    await runJob("t232.health");
    const body = await call();
    expect(body.checks.emailDead).toBe(4);
    expect(body.checks.emailRetrying).toBe(2);
    expect(body.checks.jobsFailed).toBe(1);
  });

  it("anonymous callers still get only status", async () => {
    state.viewer = null;
    expect(await call()).toEqual({ status: "ok" });
  });
});
