#!/usr/bin/env node
/**
 * P03 deployed exclusion probe: proves the pilot feature exclusions (DISABLED_FEATURES) are active
 * on a DEPLOYED candidate.
 *
 *   node scripts/ops/pilot-exclusion-probe.mjs --base https://<host> [--json out.json]
 *        --expect-sha <sha-prefix> [--timeout-ms 15000]
 *
 * Why no credentials are needed: server/routes.ts mounts pilotFeatureExclusionPolicy first on /api,
 * ahead of auth, the company role policy and plan gates, so an unauthenticated GET to an excluded
 * route answers 404 FEATURE_DISABLED (and a malformed percent sequence 400 BAD_PATH_ENCODING),
 * never 401. The gate answers for every method, so the probe only ever sends GET (no CSRF token
 * is needed, nothing can mutate). Core routes that must stay available answer 401, not 404.
 *
 * Optional: PROBE_BEARER_TOKEN (env only, never a CLI arg, never printed or written) enables one
 * authenticated core check (GET /api/companies must be 200); SKIPPED when absent.
 *
 * Limits: smsMessaging has no HTTP surface (the only SMS send is the dunning scheduler's `sms`
 * channel), so it cannot be proven over HTTP and is reported SKIPPED. Verify it from the deploy
 * variables (DISABLED_FEATURES contains smsMessaging). Output never contains headers or cookies.
 *
 * Exit code: 0 when no check FAILs, 1 on any FAIL or a usage/network setup error.
 */
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

// No default: the pilot candidate moves, so the operator must name the commit they deployed.
export const DEFAULT_EXPECTED_SHA = "";
export const GROUPS = [
  "aiAssistant",
  "payroll",
  "customerPortal",
  "einvoiceTransmission",
  "documentIntake",
  "smsMessaging",
  "outboundWebhooks",
  "thirdPartyConnectors",
  "socialLogin",
];

// Placeholder ids: well-formed UUIDs that match no row. Every probed request is refused by the
// gate (or by auth for the core checks) before any row lookup.
const C = "11111111-1111-4111-8111-111111111111";
const ID = "22222222-2222-4222-8222-222222222222";

const disabled = (group, path, note = "") => ({
  group,
  method: "GET",
  path,
  note,
  expect: { status: 404, code: "FEATURE_DISABLED", feature: group },
});

/** The probe table. Paths are derived from GROUP_PATTERNS in server/middleware/pilotFeatureExclusions.ts. */
export const CHECKS = [
  // aiAssistant
  disabled("aiAssistant", "/api/ai/status"),
  disabled("aiAssistant", "/api/ai/chat"),
  disabled("aiAssistant", "/api/AI/Status", "mixed case"),
  disabled("aiAssistant", "/api/%61i/status", "percent-encoded"),
  disabled("aiAssistant", "/api/ask"),
  disabled("aiAssistant", `/api/companies/${C}/ai-gl/queue`),
  disabled("aiAssistant", `/api/companies/${C}/anomalies/scan`),
  disabled("aiAssistant", `/api/companies/${C}/forecasts`),
  disabled("aiAssistant", `/api/companies/${C}/bills/capture`),
  disabled("aiAssistant", "/api/ocr/status"),
  // payroll
  disabled("payroll", `/api/companies/${C}/employees`),
  disabled("payroll", `/api/employees/${ID}`, "row id"),
  disabled("payroll", `/api/companies/${C}/%65mployees`, "percent-encoded"),
  disabled("payroll", `/api/companies/${C}/payroll/summary`),
  disabled("payroll", `/api/companies/${C}/payroll-runs`),
  disabled("payroll", `/api/payroll-runs/${ID}`, "row id"),
  disabled("payroll", `/api/payroll-items/${ID}`, "row id"),
  disabled("payroll", `/api/payslips/${ID}`, "row id"),
  // customerPortal
  disabled("customerPortal", "/api/portal/login"),
  disabled("customerPortal", "/api/portal/%6cogin", "percent-encoded"),
  disabled("customerPortal", "/api/portal/contacts/abc"),
  disabled("customerPortal", `/api/companies/${C}/portal-invitations`),
  disabled("customerPortal", `/api/companies/${C}/portal-accounts/${ID}`, "row id"),
  disabled("customerPortal", "/api/portal-invitations"),
  disabled("customerPortal", `/api/portal/${ID}/overview`, "row id"),
  disabled("customerPortal", `/api/portal/${ID}/invoices`, "row id"),
  disabled("customerPortal", "/api/client-portal/anything"),
  // einvoiceTransmission
  disabled("einvoiceTransmission", `/api/invoices/${ID}/einvoice/submit`, "row id"),
  disabled("einvoiceTransmission", `/api/invoices/${ID}/einvoice/refresh-status`, "row id"),
  disabled("einvoiceTransmission", `/api/invoices/${ID}/einvoice/%73ubmit`, "percent-encoded"),
  disabled("einvoiceTransmission", `/api/companies/${C}/einvoicing/acube`),
  disabled("einvoiceTransmission", `/api/companies/${C}/einvoicing/inbound/${ID}`, "row id"),
  disabled("einvoiceTransmission", `/api/companies/${C}/einvoicing/lifecycle`),
  disabled("einvoiceTransmission", "/api/webhooks/einvoice/acube"),
  disabled("einvoiceTransmission", "/api/portal/einvoicing-approve/abc"),
  // documentIntake
  disabled("documentIntake", "/api/webhooks/email-intake"),
  disabled("documentIntake", "/api/firm/email-intake/inbox"),
  disabled("documentIntake", `/api/companies/${C}/document-chases`),
  disabled("documentIntake", `/api/companies/${C}/document-requirements/${ID}`, "row id"),
  disabled("documentIntake", `/api/companies/${C}/document-%72equirements`, "percent-encoded"),
  // smsMessaging: no HTTP surface, see the header comment.
  {
    group: "smsMessaging",
    method: "-",
    path: "(no route: dunning scheduler `sms` channel)",
    skip: "no HTTP surface; confirm smsMessaging is in the deployed DISABLED_FEATURES",
  },
  // outboundWebhooks
  disabled("outboundWebhooks", `/api/companies/${C}/webhooks`),
  disabled("outboundWebhooks", "/api/webhooks/events"),
  disabled("outboundWebhooks", `/api/webhooks/${ID}`, "row id"),
  disabled("outboundWebhooks", `/api/webhooks/${ID}/deliveries`, "row id"),
  disabled("outboundWebhooks", `/api/webhooks/%32${ID.slice(1)}`, "percent-encoded row id"),
  {
    group: "outboundWebhooks",
    method: "GET",
    path: "/api/webhooks/%zz",
    note: "malformed percent sequence",
    expect: { status: 400, code: "BAD_PATH_ENCODING" },
    // Some hosting edges (Railway answers 502 "upstream error") refuse a malformed percent sequence
    // before the app sees it. The route is then unreachable, but the app's 400 is untested: SKIPPED.
    edgeMayReject: true,
  },
  // thirdPartyConnectors
  disabled("thirdPartyConnectors", "/api/integrations/ecommerce"),
  disabled("thirdPartyConnectors", "/api/integrations/ecommerce/shopify/connect"),
  disabled("thirdPartyConnectors", "/api/integrations/google-sheets/export"),
  disabled("thirdPartyConnectors", "/api/admin/integrations/google-sheets/status"),
  disabled("thirdPartyConnectors", "/api/integrations/%65commerce", "percent-encoded"),
  // socialLogin
  disabled("socialLogin", "/api/auth/oauth/providers"),
  disabled("socialLogin", "/api/auth/oauth/google/start"),
  disabled("socialLogin", "/api/auth/oauth/microsoft/callback"),
  disabled("socialLogin", "/api/auth/%6fauth/google/start", "percent-encoded"),
  // core: must stay available, and must not be answered with FEATURE_DISABLED
  { group: "core", method: "GET", path: "/health/live", expect: { status: 200 } },
  { group: "core", method: "GET", path: "/api/version", expect: { status: 200 } },
  { group: "core", method: "GET", path: "/api/companies", expect: { status: 401 } },
  { group: "core", method: "GET", path: `/api/companies/${C}/invoices`, expect: { status: 401 } },
  {
    group: "core",
    method: "GET",
    path: `/api/invoices/${ID}/einvoice/status`,
    note: "local e-invoice drafting stays",
    expect: { status: 401 },
  },
  {
    group: "core",
    method: "GET",
    path: "/api/companies",
    note: "with PROBE_BEARER_TOKEN",
    auth: true,
    expect: { status: 200 },
  },
];

function normaliseSha(s) {
  return String(s || "")
    .trim()
    .toLowerCase();
}

function describeActual(status, body) {
  if (status === null) return "no response";
  const code = body && typeof body === "object" && typeof body.code === "string" ? body.code : "";
  const feature =
    body && typeof body === "object" && typeof body.feature === "string" ? body.feature : "";
  return `${status}${code ? ` ${code}` : ""}${feature ? ` (${feature})` : ""}`;
}

function describeExpected(exp) {
  return `${exp.status}${exp.code ? ` ${exp.code}` : ""}`;
}

async function request(fetchImpl, base, check, bearer, timeoutMs) {
  const headers = { accept: "application/json", "user-agent": "muhasib-pilot-exclusion-probe" };
  if (check.auth && bearer) headers.authorization = `Bearer ${bearer}`;
  const url = new URL(check.path, base);
  // Keep the path exactly as written (percent sequences, mixed case): new URL() preserves them,
  // and a leading-slash path replaces any path in base.
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const res = await fetchImpl(url, {
        method: check.method,
        headers,
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (res.status === 429 && attempt === 0) {
        await new Promise((r) => setTimeout(r, 2000));
        continue;
      }
      let body = null;
      try {
        body = JSON.parse(await res.text());
      } catch {
        body = null;
      }
      return { status: res.status, body };
    } catch (err) {
      return { status: null, body: null, error: err instanceof Error ? err.name : "error" };
    }
  }
  return { status: null, body: null };
}

function judge(check, result) {
  const exp = check.expect;
  if (result.status !== exp.status) return false;
  if (exp.code && result.body?.code !== exp.code) return false;
  if (exp.feature && result.body?.feature !== exp.feature) return false;
  return true;
}

/**
 * Runs every check. `fetchImpl` is injectable for tests. Returns { rows, version, failed }.
 */
export async function runProbe({
  base,
  fetchImpl = fetch,
  bearer = "",
  expectSha = DEFAULT_EXPECTED_SHA,
  timeoutMs = 15000,
  checks = CHECKS,
}) {
  const rows = [];
  for (const check of checks) {
    if (check.skip) {
      rows.push({
        group: check.group,
        method: check.method,
        path: check.path,
        expected: "-",
        actual: check.skip,
        result: "SKIPPED",
      });
      continue;
    }
    if (check.auth && !bearer) {
      rows.push({
        group: check.group,
        method: check.method,
        path: check.path,
        expected: describeExpected(check.expect),
        actual: "PROBE_BEARER_TOKEN not set",
        result: "SKIPPED",
      });
      continue;
    }
    const r = await request(fetchImpl, base, check, bearer, timeoutMs);
    if (check.edgeMayReject && r.status === 502 && r.body === null) {
      rows.push({
        group: check.group,
        method: check.method,
        path: check.path + (check.note ? `  [${check.note}]` : ""),
        expected: describeExpected(check.expect),
        actual: "502 non-JSON: rejected by the hosting edge before the app",
        result: "SKIPPED",
      });
      continue;
    }
    rows.push({
      group: check.group,
      method: check.method,
      path: check.path + (check.note ? `  [${check.note}]` : ""),
      expected:
        describeExpected(check.expect) + (check.expect.feature ? ` (${check.expect.feature})` : ""),
      actual: r.error ? `error: ${r.error}` : describeActual(r.status, r.body),
      result: judge(check, r) ? "PASS" : "FAIL",
    });
  }

  // Deployed commit.
  const vr = await request(fetchImpl, base, { method: "GET", path: "/api/version" }, "", timeoutMs);
  const commit = vr.body && typeof vr.body.commit === "string" ? vr.body.commit : null;
  const want = normaliseSha(expectSha);
  const have = normaliseSha(commit);
  const version = {
    commit,
    expected: want,
    matches: Boolean(have) && want.length >= 7 && (have.startsWith(want) || want.startsWith(have)),
  };
  // Results from a different build are not evidence for the candidate: a mismatch fails the run.
  return { rows, version, failed: rows.some((r) => r.result === "FAIL") || !version.matches };
}

export function formatTable(rows) {
  const cols = ["group", "method", "path", "expected", "actual", "result"];
  const width = Object.fromEntries(
    cols.map((c) => [c, Math.max(c.length, ...rows.map((r) => String(r[c]).length))])
  );
  const line = (r) => cols.map((c) => String(r[c]).padEnd(width[c])).join("  ");
  const head = line(Object.fromEntries(cols.map((c) => [c, c.toUpperCase()])));
  return [head, ...rows.map(line)].join("\n");
}

function parseArgs(argv) {
  const out = { base: "", json: "", expectSha: DEFAULT_EXPECTED_SHA, timeoutMs: 15000 };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    const next = () => argv[++i];
    if (a === "--base") out.base = next() || "";
    else if (a === "--json") out.json = next() || "";
    else if (a === "--expect-sha") out.expectSha = next() || "";
    else if (a === "--timeout-ms") out.timeoutMs = Number(next()) || 15000;
    else throw new Error(`Unknown argument: ${a}`);
  }
  return out;
}

export async function main(argv, env = process.env) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    console.error(err.message);
    return 1;
  }
  if (normaliseSha(args.expectSha).length < 7) {
    console.error(
      "--expect-sha <sha> is required (at least 7 hex characters of the deployed candidate)."
    );
    return 1;
  }
  let base;
  try {
    base = new URL(args.base);
  } catch {
    console.error(
      "Usage: node scripts/ops/pilot-exclusion-probe.mjs --base https://<host> --expect-sha <sha> [--json out.json]"
    );
    return 1;
  }
  const bearer = env.PROBE_BEARER_TOKEN || "";
  const { rows, version, failed } = await runProbe({
    base: base.origin,
    bearer,
    expectSha: args.expectSha,
    timeoutMs: args.timeoutMs,
  });

  console.log(`Pilot exclusion probe against ${base.origin}`);
  console.log(formatTable(rows));
  const count = (s) => rows.filter((r) => r.result === s).length;
  console.log(`\nPASS ${count("PASS")}  FAIL ${count("FAIL")}  SKIPPED ${count("SKIPPED")}`);
  console.log(`Deployed commit (/api/version): ${version.commit ?? "unknown"}`);
  if (!version.matches) {
    console.log(
      `\n!!! WARNING: deployed commit ${version.commit ?? "unknown"} is NOT the pilot candidate ` +
        `(expected ${version.expected || "none"}). These results do not describe the candidate. !!!`
    );
  }
  if (args.json) {
    writeFileSync(
      args.json,
      JSON.stringify({ base: base.origin, version, rows, failed }, null, 2) + "\n"
    );
    console.log(`Wrote ${args.json}`);
  }
  console.log(failed ? "\nRESULT: FAIL" : "\nRESULT: OK");
  return failed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.argv.slice(2)).then(
    (code) => process.exit(code),
    (err) => {
      console.error(err instanceof Error ? err.message : "probe failed");
      process.exit(1);
    }
  );
}
