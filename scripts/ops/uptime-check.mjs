#!/usr/bin/env node
// Uptime check for production (T-207). No dependencies, Node 20.
// Usage: node scripts/ops/uptime-check.mjs [baseUrl]   (or PROD_URL env)
// Healthy = GET /health/ready 200 and GET /api/version JSON with status "ok".
// Exit 1 when unhealthy. When UPTIME_RESULT_FILE is set, writes a JSON summary
// there for the workflow to turn into an outage issue. Only the status line and
// x-railway-* headers are ever read or printed.
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const DEFAULT_URL = "https://nr-ai-production.up.railway.app";
const TIMEOUT_MS = 20_000;
const RETRIES = 2;
const RETRY_DELAY_MS = 30_000;

/** Fetch one URL; never throws. Returns { status, fallback, body, error }. */
export async function probe(url, { fetchImpl = fetch, timeoutMs = TIMEOUT_MS } = {}) {
  try {
    const res = await fetchImpl(url, { signal: AbortSignal.timeout(timeoutMs) });
    const fallback = res.headers?.get?.("x-railway-fallback") ?? null;
    let body = null;
    try {
      body = await res.json();
    } catch {
      body = null;
    }
    return { status: res.status, fallback, body, error: null };
  } catch (err) {
    const name = err && err.name;
    const timedOut = name === "TimeoutError" || name === "AbortError";
    return {
      status: null,
      fallback: null,
      body: null,
      error: timedOut ? "timeout" : `network-error:${(err && err.code) || name || "unknown"}`,
    };
  }
}

/** Pure decision from the two probe results. */
export function evaluateHealth(ready, version) {
  const fallback = ready.fallback || version.fallback || null;
  const base = {
    readyStatus: ready.status,
    versionStatus: version.status,
    commit: version.body?.commit ?? null,
    fallback,
  };
  if (fallback) return { ...base, healthy: false, reason: "railway-no-service" };
  if (ready.error || version.error) {
    return { ...base, healthy: false, reason: ready.error || version.error };
  }
  if (ready.status !== 200) {
    return { ...base, healthy: false, reason: `ready-status-${ready.status}` };
  }
  if (version.status !== 200 || version.body?.status !== "ok") {
    return { ...base, healthy: false, reason: "version-not-ok" };
  }
  return { ...base, healthy: true, reason: "ok" };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export async function checkOnce(baseUrl, opts = {}) {
  const root = baseUrl.replace(/\/+$/, "");
  const [ready, version] = await Promise.all([
    probe(`${root}/health/ready`, opts),
    probe(`${root}/api/version`, opts),
  ]);
  return evaluateHealth(ready, version);
}

export async function checkWithRetries(
  baseUrl,
  { retries = RETRIES, delayMs = RETRY_DELAY_MS, ...opts } = {}
) {
  let result = await checkOnce(baseUrl, opts);
  for (let i = 0; i < retries && !result.healthy; i += 1) {
    await sleep(delayMs);
    result = await checkOnce(baseUrl, opts);
  }
  return result;
}

function describe(label, url, r) {
  const fb = r.fallback ? ` x-railway-fallback=${r.fallback}` : "";
  return `${label} ${url}: ${r.healthy ? "healthy" : "UNHEALTHY"} ready=${r.readyStatus ?? "none"} version=${r.versionStatus ?? "none"} commit=${r.commit ?? "unknown"} reason=${r.reason}${fb}`;
}

async function main() {
  const url = process.argv[2] || process.env.PROD_URL || DEFAULT_URL;
  const result = await checkWithRetries(url);
  console.log(describe("production", url, result));
  if (process.env.UPTIME_RESULT_FILE) {
    writeFileSync(
      process.env.UPTIME_RESULT_FILE,
      JSON.stringify({ url, checkedAt: new Date().toISOString(), ...result })
    );
  }
  const stagingUrl = process.env.STAGING_URL;
  if (stagingUrl) {
    const staging = await checkWithRetries(stagingUrl, { retries: 0 });
    console.log(describe("staging (log only)", stagingUrl, staging));
  }
  // exitCode (not process.exit) lets pending fetch handles close cleanly on Windows.
  process.exitCode = result.healthy ? 0 : 1;
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? "").href) {
  main();
}
