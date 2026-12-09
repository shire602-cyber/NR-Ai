#!/usr/bin/env node
/**
 * Pilot probe for tracker rows P04 and P06 against a running deployment (BASE_URL).
 * Same API steps as tests/db/pilot-p04-p06-rehearsal.test.ts. Uses synthetic data it creates in
 * the OWNER account's company (one invoice, one bank account, two receipts); use a pilot test
 * company, never a customer's.
 *
 * Accounts come from env (never printed, never stored):
 *   BASE_URL                       e.g. https://pilot.example
 *   PROBE_OWNER_EMAIL / _PASSWORD  owner of the test company (PROBE_COMPANY_ID)
 *   PROBE_BOOKKEEPER_EMAIL / _PASSWORD   company_users.role = bookkeeper (or accountant) there
 *   PROBE_RESTRICTED_EMAIL / _PASSWORD   company_users.role = employee or viewer there
 *   PROBE_COMPANY_ID
 * Optional P06 firm checks (skipped when unset):
 *   PROBE_ASSIGNED_EMAIL / _PASSWORD     firm staff assigned to PROBE_CLIENT_COMPANY_ID
 *   PROBE_UNASSIGNED_EMAIL / _PASSWORD   firm staff NOT assigned to it
 *   PROBE_CLIENT_COMPANY_ID
 * Accounts with MFA enabled are not supported (the script stops with a clear message).
 *
 * Checks: P04 restricted role refused and bookkeeper reconciles (then replay is a no-op), duplicate
 * receipt rejected with 409, the disabled intake routes answer 404 FEATURE_DISABLED; P06 assigned
 * firm staff reach the client's books and unassigned staff of the same firm get 403
 * COMPANY_ACCESS_DENIED with no data. Only status codes and error codes are printed; credentials
 * and tokens are never logged.
 * Skipped (printed as SKIP): the P06 firm checks when the PROBE_ASSIGNED_*, PROBE_UNASSIGNED_* or
 * PROBE_CLIENT_COMPANY_ID variables are unset.
 *
 * Not covered (needs an inbox or a TOTP device): password reset completion, verification links,
 * MFA challenge. Run the deployment with DISABLED_FEATURES set as in the runbook.
 * Exit code 0 = every check passed, 1 = a check failed, 2 = missing configuration.
 */
const env = process.env;
const BASE = (env.BASE_URL ?? "").replace(/\/+$/, "");
if (!BASE) {
  console.error("BASE_URL is required");
  process.exit(2);
}

let failures = 0;
const results = [];
function check(name, ok, detail) {
  results.push({ name, ok });
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? `  (${detail})` : ""}`);
}

async function call(token, method, path, body, headers = {}) {
  const res = await fetch(`${BASE}${path}`, {
    method,
    headers: {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...headers,
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = JSON.parse(text);
  } catch {
    /* non-JSON body */
  }
  return { status: res.status, body: json, text };
}

async function login(prefix) {
  const email = env[`PROBE_${prefix}_EMAIL`];
  const password = env[`PROBE_${prefix}_PASSWORD`];
  if (!email || !password) return null;
  const res = await call(null, "POST", "/api/auth/login", { email, password });
  if (res.body?.mfaRequired) {
    console.error(`PROBE_${prefix}: MFA is enabled on this account; use an account without MFA`);
    process.exit(2);
  }
  if (res.status !== 200 || !res.body?.token) {
    console.error(`PROBE_${prefix}: login failed with status ${res.status}`);
    process.exit(2);
  }
  return res.body.token;
}

const companyId = env.PROBE_COMPANY_ID;
const owner = await login("OWNER");
const bookkeeper = await login("BOOKKEEPER");
const restricted = await login("RESTRICTED");
if (!companyId || !owner || !bookkeeper || !restricted) {
  console.error("PROBE_COMPANY_ID and the OWNER, BOOKKEEPER and RESTRICTED accounts are required");
  process.exit(2);
}
const co = `/api/companies/${companyId}`;
const tag = Date.now().toString(36);

// ── P04: reconcile ───────────────────────────────────────────────────────────
async function prepareLine() {
  const ba = await call(owner, "POST", `${co}/bank-accounts`, {
    nameEn: `Probe account ${tag}${Math.random().toString(36).slice(2, 5)}`,
    bankName: "Probe Bank",
    currency: "AED",
  });
  const inv = await call(owner, "POST", `${co}/invoices`, {
    customerName: "Probe Customer LLC",
    date: new Date().toISOString().slice(0, 10),
    lines: [{ description: "Probe", quantity: 1, unitPrice: 100, vatRate: 5 }],
  });
  if (ba.status !== 201 || inv.status !== 200) {
    console.error(`set-up failed: bank account ${ba.status}, invoice ${inv.status}`);
    process.exit(2);
  }
  await call(owner, "PATCH", `/api/invoices/${inv.body.id}/status`, { status: "sent" });
  const day = new Date().toISOString().slice(0, 10);
  await call(owner, "POST", `${co}/bank-statements/import`, {
    bankAccountId: ba.body.id,
    csvContent: `Date,Description,Debit,Credit\n${day},PROBE ${inv.body.number},,105.00`,
    acknowledgeAmbiguity: true,
  });
  const lines = await call(
    owner,
    "GET",
    `${co}/bank-statements/transactions?bankAccountId=${ba.body.id}`
  );
  return { invoiceId: inv.body.id, transactionId: lines.body?.[0]?.id };
}

const one = await prepareLine();
const matchPath = (tid) => `${co}/bank-statements/${tid}/match`;
const refused = await call(restricted, "POST", matchPath(one.transactionId), {
  matchedType: "invoice",
  matchedId: one.invoiceId,
});
check(
  "P04 restricted role refused reconciliation (403 PERMISSION_DENIED)",
  refused.status === 403 && refused.body?.code === "PERMISSION_DENIED",
  `status ${refused.status}, code ${refused.body?.code}`
);
const matched = await call(bookkeeper, "POST", matchPath(one.transactionId), {
  matchedType: "invoice",
  matchedId: one.invoiceId,
});
check(
  "P04 bookkeeper reconciles (201 applied)",
  matched.status === 201 && matched.body?.status === "applied",
  `status ${matched.status}, result ${matched.body?.status}`
);
const replay = await call(bookkeeper, "POST", matchPath(one.transactionId), {
  matchedType: "invoice",
  matchedId: one.invoiceId,
});
check(
  "P04 repeating the match is a no-op replay (200)",
  replay.status === 200 && replay.body?.replayed === true,
  `status ${replay.status}`
);

// ── P04: duplicate receipt ───────────────────────────────────────────────────
const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";
const receipt = {
  merchant: `Probe ${tag}`,
  date: new Date().toISOString().slice(0, 10),
  amount: 10 + (Date.now() % 90),
  vatAmount: 0,
  currency: "AED",
  imageData: PNG,
};
const before = await call(owner, "GET", `${co}/receipts`);
const r1 = await call(owner, "POST", `${co}/receipts`, receipt);
const r2 = await call(owner, "POST", `${co}/receipts`, receipt);
const after = await call(owner, "GET", `${co}/receipts`);
const count = (r) => (Array.isArray(r.body) ? r.body.length : (r.body?.receipts?.length ?? NaN));
check(
  "P04 same receipt twice: first accepted, second 409 DUPLICATE_RECEIPT",
  r1.status < 300 && r2.status === 409 && r2.body?.code === "DUPLICATE_RECEIPT",
  `first ${r1.status}, second ${r2.status} ${r2.body?.code}`
);
check(
  "P04 exactly one receipt was added",
  count(after) - count(before) === 1,
  `list grew by ${count(after) - count(before)}`
);

// ── P04: disabled intake routes ──────────────────────────────────────────────
const disabled = [
  ["POST", "/api/ocr/process"],
  ["GET", "/api/ocr/status"],
  ["POST", `${co}/bills/capture`],
  ["POST", "/api/webhooks/email-intake"],
  ["GET", "/api/firm/email-intake/sources"],
];
for (const [method, path] of disabled) {
  const res = await call(owner, method, path, method === "POST" ? {} : undefined);
  check(
    `P04 ${method} ${path.replace(companyId, ":companyId")} is 404 FEATURE_DISABLED`,
    res.status === 404 && res.body?.code === "FEATURE_DISABLED",
    `status ${res.status}, code ${res.body?.code}`
  );
}

// ── P06: firm access ─────────────────────────────────────────────────────────
const clientId = env.PROBE_CLIENT_COMPANY_ID;
const assigned = await login("ASSIGNED");
const unassigned = await login("UNASSIGNED");
if (clientId && assigned && unassigned) {
  const books = `/api/companies/${clientId}/accounts`;
  const a = await call(assigned, "GET", books);
  check(
    "P06 assigned firm staff reach the client's books (200)",
    a.status === 200,
    `status ${a.status}`
  );
  const u = await call(unassigned, "GET", books);
  check(
    "P06 unassigned firm staff get 403 COMPANY_ACCESS_DENIED and no data",
    u.status === 403 && u.body?.code === "COMPANY_ACCESS_DENIED" && !Array.isArray(u.body),
    `status ${u.status}, code ${u.body?.code}`
  );
} else {
  console.log(
    "SKIP  P06 firm access (PROBE_ASSIGNED_*, PROBE_UNASSIGNED_*, PROBE_CLIENT_COMPANY_ID unset)"
  );
}

console.log(`\n${results.length - failures}/${results.length} checks passed`);
process.exit(failures ? 1 : 0);
