// AI graceful-degradation regression.
//
// The product is "AI accounting software", but the AI runs on an external key
// (OPENAI_API_KEY) that is NOT set in CI or in any environment before the key is
// provisioned. In that state the AI features must degrade to a clear 503
// "not configured" response.
//
// Runs with NO key on purpose. If OPENAI_API_KEY *is* set, the AI paths return
// 200 and the "must not 500" assertion still holds.

import { readFileSync } from "node:fs";
import { fail as abort, throttledFetch } from "./_http.mjs";
import { withRegisterLogin } from "./register-compat.mjs";

const api = withRegisterLogin(apiRaw, { status: "s", body: "j" });
const BASE = process.env.BASE_URL || "http://127.0.0.1:5000";
let pass = 0,
  fail = 0;
const fails = [];
const ok = (name, cond, detail) => {
  if (cond) {
    pass++;
    console.log("PASS  " + name);
  } else {
    fail++;
    fails.push(name + " :: " + JSON.stringify(detail));
    console.log("FAIL  " + name + "  " + JSON.stringify(detail));
  }
};
async function apiRaw(m, p, o = {}) {
  const h = { "Content-Type": "application/json" };
  if (o.token) h.Authorization = "Bearer " + o.token;
  const r = await throttledFetch(BASE + p, {
    method: m,
    headers: h,
    body: o.body === undefined ? undefined : JSON.stringify(o.body),
  });
  const t = await r.text();
  let j = null;
  try {
    j = JSON.parse(t);
  } catch {}
  return { s: r.status, j, t };
}

async function main() {
  const s = Math.random().toString(36).slice(2, 8);
  const reg = await api("POST", "/api/auth/register", {
    body: { name: "AID", email: `aid_${s}@e.com`, password: "Password123!" },
  });
  if (!reg.j?.token)
    abort("registration failed (after rate-limit retries)", {
      status: reg.s,
      body: reg.t?.slice(0, 200),
    });
  const token = reg.j.token,
    cid = reg.j.company.id;
  await api("PATCH", `/api/companies/${cid}`, {
    token,
    body: { trnVatNumber: "100123456700003", vatRegistered: true, emirate: "dubai" },
  });

  // The OpenAI-only endpoints. Each must never 500.
  // OCR validates the upload first (a corrupt image is a 400), so send a real 1x1 PNG.
  const calls = [
    [
      "cfo-advice",
      "POST",
      "/api/ai/cfo-advice",
      { companyId: cid, question: "how is my cash flow?" },
    ],
    ["detect-anomalies", "POST", "/api/ai/detect-anomalies", { companyId: cid }],
    ["nl-gateway", "POST", "/api/ai/nl-gateway", { companyId: cid, message: "what is my revenue" }],
    [
      "ocr/process",
      "POST",
      "/api/ocr/process",
      {
        companyId: cid,
        imageData:
          "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      },
    ],
  ];

  const noKey = !process.env.OPENAI_API_KEY;
  for (const [name, m, p, body] of calls) {
    const r = await api(m, p, { token, body });
    ok(`AI ${name} never returns 500`, r.s !== 500, {
      status: r.s,
      msg: String(r.j?.message).slice(0, 60),
    });
    if (noKey) {
      ok(`AI ${name} degrades to 503 when unconfigured`, r.s === 503, {
        status: r.s,
        code: r.j?.code,
        msg: String(r.j?.message).slice(0, 60),
      });
    }
  }

  // T-025: every other route registered in server/routes/ai.routes.ts (plus the OCR status route).
  // With no provider key each must answer with a clean 2xx/4xx/503, never a 500.
  const guid = "00000000-0000-4000-8000-000000000000";
  const label = (m, p) => `${m} ${p.split("?")[0].replace(cid, ":companyId").replace(guid, ":id")}`;
  const covered = new Set([
    "POST /api/ai/parse-bank-statement",
    "POST /api/ai/cfo-advice",
    "POST /api/ai/detect-anomalies",
    "POST /api/ai/forecast-cashflow",
    "POST /api/ai/nl-gateway",
  ]);
  const more = [
    [
      "POST",
      "/api/ai/categorize",
      { companyId: cid, description: "Taxi to client", amount: 25, currency: "AED" },
    ],
    [
      "POST",
      "/api/ai/batch-categorize",
      { companyId: cid, transactions: [{ description: "Taxi", amount: 25 }] },
    ],
    ["GET", `/api/companies/${cid}/anomaly-alerts`],
    ["POST", `/api/anomaly-alerts/${guid}/resolve`, { note: "checked" }],
    ["POST", "/api/ai/reconcile", { companyId: cid }],
    ["GET", `/api/companies/${cid}/bank-transactions`],
    ["POST", `/api/companies/${cid}/bank-transactions`, {}],
    ["POST", `/api/companies/${cid}/bank-transactions/import`, { text: "01/01 PMT 500" }],
    ["GET", `/api/companies/${cid}/forecasts`],
    ["POST", "/api/ai/classification-feedback", { classificationId: guid, wasAccepted: true }],
    ["POST", "/api/ai/autopilot/process", { companyId: cid, ocr: { merchant: "Cafe", total: 10 } }],
    ["GET", `/api/ai/classifier-stats?companyId=${cid}`],
    ["GET", `/api/ai/classifier-config?companyId=${cid}`],
    ["PATCH", "/api/ai/classifier-config", { companyId: cid, autopilotEnabled: false }],
    ["GET", "/api/ai/status"],
    ["POST", "/api/ask", { companyId: cid, message: "what is my revenue" }],
    ["POST", "/api/ai/chat", { companyId: cid, message: "what is my revenue" }],
    ["GET", `/api/ask/history?companyId=${cid}`],
    ["GET", `/api/autocomplete/accounts?companyId=${cid}&q=a`],
    ["GET", `/api/autocomplete/customers?companyId=${cid}&q=a`],
    ["GET", `/api/autocomplete/merchants?companyId=${cid}&q=a`],
    ["GET", `/api/autocomplete/descriptions?companyId=${cid}&q=a`],
    ["POST", "/api/ai/smart-suggest", { companyId: cid, context: {}, fieldType: "category" }],
    ["GET", "/api/ocr/status"],
  ];
  for (const [m, p, body] of more) {
    const r = await api(m, p, { token, body });
    // 503 is the intended degraded answer (provider unavailable) and is allowed on purpose.
    ok(`AI route ${label(m, p)} never returns 500`, r.s < 500 || r.s === 503, {
      status: r.s,
      code: r.j?.code,
      msg: String(r.j?.message).slice(0, 60),
    });
    covered.add(label(m, p));
  }

  // Drift guard: any route newly registered in ai.routes.ts must be added to this test.
  // Reads the route file as text because the live app does not expose its registered routes;
  // a new AI route must not ship without a degradation check.
  const src = readFileSync(new URL("../../server/routes/ai.routes.ts", import.meta.url), "utf8");
  const registered = [];
  for (const mt of src.matchAll(/app\.(get|post|patch|put|delete)\(\s*(\[[^\]]*\]|"[^"]*")/g)) {
    for (const path of mt[2].match(/"[^"]*"/g))
      registered.push(`${mt[1].toUpperCase()} ${path.slice(1, -1)}`);
  }
  const missing = registered.filter((r) => !covered.has(r));
  ok(
    `degradation test covers all ${registered.length} routes in ai.routes.ts`,
    registered.length > 20 && missing.length === 0,
    { missing }
  );

  const statement = await api("POST", "/api/ai/parse-bank-statement", {
    token,
    body: { companyId: cid, text: "01/01 PMT 500" },
  });
  ok(
    "legacy statement extraction directs callers to CSV",
    statement.s === 410 && statement.j?.code === "STATEMENT_CSV_REQUIRED",
    { status: statement.s, code: statement.j?.code }
  );

  // The cash-flow forecast is document driven (S3): no model call, so no key is needed. An empty
  // company has nothing to forecast -> 400 INSUFFICIENT_DATA, never 500 and never a fabricated row.
  const fc = await api("POST", "/api/ai/forecast-cashflow", {
    token,
    body: { companyId: cid, days: 90 },
  });
  ok("forecast-cashflow never returns 500", fc.s !== 500, { status: fc.s });
  ok(
    "forecast-cashflow on empty books is INSUFFICIENT_DATA",
    fc.s === 400 && fc.j?.code === "INSUFFICIENT_DATA",
    { status: fc.s, code: fc.j?.code }
  );

  // Auth must be enforced on the AI surface.
  const noAuth = await api("POST", "/api/ai/categorize", {
    body: { companyId: cid, description: "x", amount: 1, currency: "AED" },
  });
  ok(
    "AI surface enforces auth (POST without a token → 401/403)",
    noAuth.s === 401 || noAuth.s === 403,
    { status: noAuth.s }
  );

  console.log(`\n==== ${pass} passed, ${fail} failed ====`);
  if (fail) {
    console.log("FAILURES:\n - " + fails.join("\n - "));
    process.exit(1);
  }
}
main().catch((e) => {
  console.error("CRASH", e);
  process.exit(2);
});
