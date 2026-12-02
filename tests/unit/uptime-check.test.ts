import { describe, expect, it, vi } from "vitest";
// @ts-expect-error plain .mjs ops script without types
import { checkOnce, evaluateHealth, probe } from "../../scripts/ops/uptime-check.mjs";

const res = (status: number, body: unknown, headers: Record<string, string> = {}) => ({
  status,
  headers: new Headers(headers),
  json: async () => body,
});

describe("uptime-check", () => {
  it("is healthy on 200 and status ok", async () => {
    const fetchImpl = vi.fn(async (url: string) =>
      url.endsWith("/api/version") ? res(200, { status: "ok", commit: "abc123" }) : res(200, {})
    );
    const r = await checkOnce("https://x.test/", { fetchImpl });
    expect(r).toMatchObject({ healthy: true, reason: "ok", commit: "abc123" });
  });

  it("flags x-railway-fallback 404 as railway-no-service", async () => {
    const fetchImpl = vi.fn(async () =>
      res(404, { message: "Application not found" }, { "x-railway-fallback": "true" })
    );
    const r = await checkOnce("https://x.test", { fetchImpl });
    expect(r.healthy).toBe(false);
    expect(r.reason).toBe("railway-no-service");
    expect(r.readyStatus).toBe(404);
  });

  it("is unhealthy on timeout", async () => {
    const fetchImpl = vi.fn(async () => {
      throw Object.assign(new Error("t"), { name: "TimeoutError" });
    });
    const r = await checkOnce("https://x.test", { fetchImpl });
    expect(r).toMatchObject({ healthy: false, reason: "timeout" });
    expect((await probe("https://x.test", { fetchImpl })).error).toBe("timeout");
  });

  it("is unhealthy on 503 ready or non-ok version body", () => {
    const ok = { status: 200, fallback: null, body: { status: "ok" }, error: null };
    expect(evaluateHealth({ ...ok, status: 503 }, ok).reason).toBe("ready-status-503");
    expect(evaluateHealth(ok, { ...ok, body: { status: "bad" } }).reason).toBe("version-not-ok");
  });
});
