/**
 * P03: scripts/ops/pilot-exclusion-probe.mjs against a local server that mounts the REAL
 * pilotFeatureExclusionPolicy (the same middleware server/routes.ts mounts first on /api).
 * Booting the full app needs a database, so the surrounding routes are a stub: health, version,
 * and a 401 for everything else under /api (what auth answers for an unauthenticated caller).
 */
import express from "express";
import { createServer, type Server } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pilotFeatureExclusionPolicy } from "../../server/middleware/pilotFeatureExclusions";
// @ts-expect-error plain ESM script without types
import { runProbe, GROUPS, CHECKS, formatTable } from "../../scripts/ops/pilot-exclusion-probe.mjs";

const NINE =
  "aiAssistant,payroll,customerPortal,einvoiceTransmission,documentIntake,smsMessaging,outboundWebhooks,thirdPartyConnectors,socialLogin";
const SHA = "923c07478615707a8c02649522941a8bc1de8b28";
const TOKEN = ["not", "a", "real", "token"].join("-");

const servers: Server[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(servers.splice(0).map((s) => new Promise<void>((r) => s.close(() => r()))));
});

async function start(): Promise<string> {
  const app = express();
  app.get("/health/live", (_req, res) => res.json({ status: "ok" }));
  app.get("/api/version", (_req, res) => res.json({ status: "ok", commit: SHA }));
  app.use("/api", pilotFeatureExclusionPolicy);
  app.use("/api", (req, res) => {
    if (req.headers.authorization === `Bearer ${TOKEN}`) return res.json([]);
    res.status(401).json({ message: "Unauthorized" });
  });
  const server = createServer(app);
  servers.push(server);
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

describe("P03 pilot exclusion probe", () => {
  it("covers all nine groups and core", () => {
    const seen = new Set(CHECKS.map((c: { group: string }) => c.group));
    for (const g of GROUPS) expect(seen.has(g)).toBe(true);
    expect(seen.has("core")).toBe(true);
    expect(
      CHECKS.some((c: { path: string }) => /%[0-9a-f]{2}/i.test(c.path)),
      "percent-encoded variant"
    ).toBe(true);
  });

  it("passes everywhere with the nine groups disabled", async () => {
    vi.stubEnv("DISABLED_FEATURES", NINE);
    const base = await start();
    const { rows, failed, version } = await runProbe({ base, expectSha: SHA, timeoutMs: 5000 });
    expect(rows.filter((r: { result: string }) => r.result === "FAIL")).toEqual([]);
    expect(failed).toBe(false);
    expect(version.matches).toBe(true);
    const skipped = rows.filter((r: { result: string }) => r.result === "SKIPPED");
    expect(skipped.map((r: { group: string }) => r.group).sort()).toEqual(["core", "smsMessaging"]);
    expect(formatTable(rows)).not.toContain(TOKEN);
  });

  it("runs the authenticated core check when PROBE_BEARER_TOKEN is supplied", async () => {
    vi.stubEnv("DISABLED_FEATURES", NINE);
    const base = await start();
    const { rows, failed } = await runProbe({
      base,
      bearer: TOKEN,
      expectSha: SHA,
      timeoutMs: 5000,
    });
    expect(failed).toBe(false);
    expect(rows.filter((r: { result: string }) => r.result === "SKIPPED")).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain(TOKEN);
  });

  it("fails when exclusions are not active and warns on a different commit", async () => {
    vi.stubEnv("DISABLED_FEATURES", "");
    const base = await start();
    const { rows, failed, version } = await runProbe({
      base,
      expectSha: "deadbee",
      timeoutMs: 5000,
    });
    expect(failed).toBe(true);
    expect(
      rows.filter(
        (r: { group: string; result: string }) => r.group !== "core" && r.result === "FAIL"
      ).length
    ).toBeGreaterThan(30);
    expect(version.matches).toBe(false);
  });

  it("fails the run on a commit mismatch even when every exclusion passes", async () => {
    vi.stubEnv("DISABLED_FEATURES", NINE);
    const base = await start();
    const { rows, failed, version } = await runProbe({
      base,
      expectSha: "deadbee",
      timeoutMs: 5000,
    });
    expect(rows.some((r: { result: string }) => r.result === "FAIL")).toBe(false);
    expect(version.matches).toBe(false);
    expect(failed).toBe(true);
  });

  it("does not match when no expected commit is given", async () => {
    vi.stubEnv("DISABLED_FEATURES", NINE);
    const base = await start();
    const { failed, version } = await runProbe({ base, timeoutMs: 5000 });
    expect(version.matches).toBe(false);
    expect(failed).toBe(true);
  });

  it("reports a malformed path the hosting edge refuses (502, not JSON) as SKIPPED, not FAIL", async () => {
    vi.stubEnv("DISABLED_FEATURES", NINE);
    const base = await start();
    const edge: typeof fetch = (input, init) =>
      String(input).includes("%zz")
        ? Promise.resolve(new Response("upstream error", { status: 502 }))
        : fetch(input, init);
    const { rows, failed } = await runProbe({
      base,
      fetchImpl: edge,
      expectSha: SHA,
      timeoutMs: 5000,
    });
    const row = rows.find((r: { path: string }) => r.path.includes("%zz"));
    expect(row.result).toBe("SKIPPED");
    expect(failed).toBe(false);
  });

  it("still FAILs a JSON 502 from the app on the malformed path", async () => {
    vi.stubEnv("DISABLED_FEATURES", NINE);
    const base = await start();
    const app502: typeof fetch = (input, init) =>
      String(input).includes("%zz")
        ? Promise.resolve(new Response(JSON.stringify({ code: "X" }), { status: 502 }))
        : fetch(input, init);
    const { rows, failed } = await runProbe({
      base,
      fetchImpl: app502,
      expectSha: SHA,
      timeoutMs: 5000,
    });
    expect(rows.find((r: { path: string }) => r.path.includes("%zz")).result).toBe("FAIL");
    expect(failed).toBe(true);
  });
});
