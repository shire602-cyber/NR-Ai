/**
 * Pilot acceptance rehearsal for tracker rows P04 (banking and receipt integrity) and P06 (login,
 * roles and firm access), run on the frozen pilot revision with DISABLED_FEATURES set the way the
 * pilot deploys. Synthetic data only; every step goes through the HTTP API.
 *
 * P06's closing evidence needs a real inbox, so this only rehearses the rest: reset links and
 * verification links are read from the captured outbox transport (never logged or printed).
 *
 * Why the set-up uses h.sql in places: user rows with a firm_role and a back-dated import are
 * fixtures, not the thing under test; every assertion goes through the API.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { generateSync } from "otplib";
import { freezeTime, useHarness, type Tenant } from "./harness";
import { FAKE_PASSWORD } from "../fixtures/credentials/fake-credentials";
import type { OutgoingEmail } from "../../server/outbox";
import { RECOMMENDED_PILOT_DISABLED_FEATURES } from "../../shared/pilot-exclusions";

// The pilot deployment (docs/release/DEPLOY-RUNBOOK.md). Read per request by
// server/config/pilot-exclusions.ts, so setting it before the harness starts is enough. Both
// variables are restored in afterAll so nothing leaks into later code in the same worker.
const ENV_KEYS = ["DISABLED_FEATURES", "FIRM_SELF_SIGNUP"] as const;
const prevEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
process.env.DISABLED_FEATURES = RECOMMENDED_PILOT_DISABLED_FEATURES;
process.env.FIRM_SELF_SIGNUP = "true";
afterAll(() => {
  for (const k of ENV_KEYS) {
    if (prevEnv[k] === undefined) delete process.env[k];
    else process.env[k] = prevEnv[k];
  }
});

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const uniq = () => randomBytes(4).toString("hex");
const STRONG = FAKE_PASSWORD;
const NEW_PASSWORD = `${FAKE_PASSWORD}-changed`;

const PNG =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8DwHwAFBQIAX8jx0gAAAABJRU5ErkJggg==";

const sent: OutgoingEmail[] = [];
let restoreTime: (() => void) | null = null;

beforeEach(async () => {
  sent.length = 0;
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride({
    name: "test",
    send: async (m) => {
      sent.push(m);
      return { providerMessageId: `test-${sent.length}` };
    },
  });
});

afterEach(async () => {
  restoreTime?.();
  restoreTime = null;
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride(null);
});

// ─── P04 fixtures ─────────────────────────────────────────────────────────────

async function bankTenant(): Promise<Tenant> {
  const t = await h.createTenant({ name: "Pilot Bank" });
  const r = await t.as.patch(base(t), {
    trnVatNumber: "100123456700003",
    vatRegistered: true,
    emirate: "dubai",
  });
  expect(r.status, r.text).toBe(200);
  return t;
}

/** Invite a person into the company with `role` and walk the real accept route. */
async function inviteAndAccept(owner: Tenant, role: string): Promise<Tenant> {
  const email = `pilot-${role}-${uniq()}@example.test`;
  const inv = await owner.as.post(`${base(owner)}/team/invite`, { email, role });
  expect(inv.status, inv.text).toBe(201);
  const token = new URL(inv.body.inviteUrl).searchParams.get("teamInvite")!;
  const csrf = await fetch(`${h.baseUrl}/api/csrf-token`);
  const { csrfToken } = (await csrf.json()) as { csrfToken: string };
  const cookie = csrf.headers
    .getSetCookie()
    .map((c) => c.split(";")[0])
    .join("; ");
  const accept = await h.anon.post(
    `/api/team-invitations/${token}/accept`,
    { name: `Pilot ${role}`, password: STRONG },
    { headers: { Cookie: cookie, "X-CSRF-Token": csrfToken } }
  );
  expect(accept.status, accept.text).toBe(200);
  const login = await h.anon.post("/api/auth/login", { email, password: STRONG });
  expect(login.status, login.text).toBe(200);
  return {
    user: { id: accept.body.user?.id ?? login.body.user?.id, email, name: `Pilot ${role}` },
    company: owner.company,
    email,
    password: STRONG,
    token: login.body.token as string,
    as: h.client(login.body.token as string),
  };
}

async function openInvoiceAndBankLine(t: Tenant, suffix = uniq()) {
  const ba = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: `Pilot current ${suffix}`,
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(ba.status, ba.text).toBe(201);
  const inv = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Pilot Customer LLC",
    date: "2026-10-01",
    lines: [{ description: "Services", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  const sentInv = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(sentInv.status, sentInv.text).toBeLessThan(300);
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: ba.body.id,
    csvContent: `Date,Description,Debit,Credit\n2026-10-08,PILOT CUSTOMER ${inv.body.number},,1050.00`,
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const list = await t.as.get(
    `${base(t)}/bank-statements/transactions?bankAccountId=${ba.body.id}`
  );
  expect(list.status, list.text).toBe(200);
  expect(list.body).toHaveLength(1);
  return { invoiceId: inv.body.id as string, transactionId: list.body[0].id as string };
}

const txState = (id: string) =>
  h.sql<{ is_reconciled: boolean; match_status: string; matched_invoice_id: string | null }>(
    "SELECT is_reconciled, match_status, matched_invoice_id FROM bank_transactions WHERE id = $1",
    [id]
  );

const receiptsOf = (companyId: string) =>
  h.sql<{ id: string }>("SELECT id FROM receipts WHERE company_id = $1", [companyId]);

// ─── P04 ──────────────────────────────────────────────────────────────────────

describe("[P04] banking and receipt integrity on the pilot setting", () => {
  it("[P04] the pilot exclusions are active (precondition)", async () => {
    const t = await h.createTenant({ name: "Pilot precondition" });
    const res = await t.as.post("/api/ocr/process", {});
    expect(res.status, res.text).toBe(404);
    expect(res.body.code).toBe("FEATURE_DISABLED");
  });

  it("[P04] an invited bookkeeper reconciles a bank line through the match route (applyMatch)", async () => {
    const owner = await bankTenant();
    const { invoiceId, transactionId } = await openInvoiceAndBankLine(owner);
    const bookkeeper = await inviteAndAccept(owner, "bookkeeper");
    const [membership] = await h.sql<{ role: string }>(
      "SELECT cu.role FROM company_users cu JOIN users u ON u.id = cu.user_id WHERE cu.company_id = $1 AND u.email = $2",
      [owner.company.id, bookkeeper.email]
    );
    expect(membership.role).toBe("bookkeeper");

    const match = await bookkeeper.as.post(
      `${base(owner)}/bank-statements/${transactionId}/match`,
      {
        matchedType: "invoice",
        matchedId: invoiceId,
      }
    );
    expect(match.status, match.text).toBe(201);
    expect(match.body.status).toBe("applied");
    expect(match.body.replayed).toBe(false);
    expect(await txState(transactionId)).toEqual([
      { is_reconciled: true, match_status: "matched", matched_invoice_id: invoiceId },
    ]);
    const [inv] = await h.sql<{ status: string }>("SELECT status FROM invoices WHERE id = $1", [
      invoiceId,
    ]);
    expect(inv.status).toBe("paid");
    const payments = await h.sql("SELECT id FROM invoice_payments WHERE invoice_id = $1", [
      invoiceId,
    ]);
    expect(payments).toHaveLength(1);

    // Repeating the same match is a no-op (replay), not a second payment.
    const again = await bookkeeper.as.post(
      `${base(owner)}/bank-statements/${transactionId}/match`,
      { matchedType: "invoice", matchedId: invoiceId }
    );
    expect(again.status, again.text).toBe(200);
    expect(again.body.replayed).toBe(true);
    expect(
      await h.sql("SELECT id FROM invoice_payments WHERE invoice_id = $1", [invoiceId])
    ).toHaveLength(1);
  });

  it.each(["employee", "viewer"])(
    "[P04] a %s is refused the same reconciliation and nothing changes",
    async (role) => {
      const owner = await bankTenant();
      const { invoiceId, transactionId } = await openInvoiceAndBankLine(owner);
      const restricted = await inviteAndAccept(owner, role);

      const match = await restricted.as.post(
        `${base(owner)}/bank-statements/${transactionId}/match`,
        { matchedType: "invoice", matchedId: invoiceId }
      );
      expect(match.status, match.text).toBe(403);
      expect(match.body.code).toBe("PERMISSION_DENIED");
      expect(await txState(transactionId)).toEqual([
        { is_reconciled: false, match_status: "unmatched", matched_invoice_id: null },
      ]);
      expect(
        await h.sql("SELECT id FROM invoice_payments WHERE invoice_id = $1", [invoiceId])
      ).toHaveLength(0);
      // The sibling write seam is refused too.
      const entry = await restricted.as.post(
        `${base(owner)}/bank-statements/${transactionId}/create-entry`,
        { accountId: "00000000-0000-4000-8000-000000000000" }
      );
      expect(entry.status, entry.text).toBe(403);
    }
  );

  it("[P04] the same receipt uploaded twice creates exactly one receipt (409 DUPLICATE_RECEIPT)", async () => {
    const t = await h.createTenant({ name: "Pilot receipts" });
    const body = {
      merchant: "Pilot Stationers",
      date: "2026-10-05",
      amount: 100,
      vatAmount: 5,
      currency: "AED",
      imageData: PNG,
    };
    const first = await t.as.post(`${base(t)}/receipts`, body);
    expect(first.status, first.text).toBeLessThan(300);
    const second = await t.as.post(`${base(t)}/receipts`, body);
    expect(second.status, second.text).toBe(409);
    expect(second.body.code).toBe("DUPLICATE_RECEIPT");
    expect(second.body.duplicateOf.id).toBe(first.body.id);
    expect(await receiptsOf(t.company.id)).toHaveLength(1);

    // A client retry carrying the same captureId replays the stored receipt (still one row).
    const captureId = randomUUID();
    const c1 = await t.as.post(`${base(t)}/receipts`, {
      ...body,
      merchant: "Pilot Cafe",
      amount: 20,
      vatAmount: 1,
      imageData: undefined,
      captureId,
    });
    const c2 = await t.as.post(`${base(t)}/receipts`, {
      ...body,
      merchant: "Pilot Cafe",
      amount: 20,
      vatAmount: 1,
      imageData: undefined,
      captureId,
    });
    expect(c1.status, c1.text).toBeLessThan(300);
    expect(c2.status, c2.text).toBe(200);
    expect(c2.body.id).toBe(c1.body.id);
    expect(await receiptsOf(t.company.id)).toHaveLength(2);
  });

  it("[P04] intake routes disabled under the pilot setting answer 404 FEATURE_DISABLED", async () => {
    const t = await h.createTenant({ name: "Pilot intake" });
    const firm = await h.createTenant({ name: "Pilot intake firm", firmRole: "firm_owner" });
    const cid = t.company.id;
    const routes: Array<[string, "GET" | "POST", string, string]> = [
      ["OCR process", "POST", "/api/ocr/process", "aiAssistant"],
      ["OCR status", "GET", "/api/ocr/status", "aiAssistant"],
      ["bill capture", "POST", `/api/companies/${cid}/bills/capture`, "aiAssistant"],
      ["AI receipt autopilot", "POST", "/api/ai/autopilot/process", "aiAssistant"],
      ["firm bulk OCR", "POST", "/api/firm/bulk/ocr", "aiAssistant"],
      ["email intake webhook", "POST", "/api/webhooks/email-intake", "documentIntake"],
      ["email intake sources", "GET", "/api/firm/email-intake/sources", "documentIntake"],
      ["email intake poll", "POST", "/api/firm/email-intake/poll", "documentIntake"],
      ["document chases", "GET", `/api/companies/${cid}/document-chases`, "documentIntake"],
    ];
    const observed: string[] = [];
    for (const [label, method, path, feature] of routes) {
      const caller = path.startsWith("/api/firm") ? firm : t;
      const res = method === "GET" ? await caller.as.get(path) : await caller.as.post(path, {});
      observed.push(
        `${label}: ${method} ${path.replace(cid, ":companyId")} -> ${res.status} ${res.body?.code}`
      );
      expect(res.status, `${label}: ${res.text}`).toBe(404);
      expect(res.body.code, label).toBe("FEATURE_DISABLED");
      expect(res.body.feature, label).toBe(feature);
    }
    // The enabled manual path is untouched: a plain receipt list still answers.
    const enabled = await t.as.get(`${base(t)}/receipts`);
    expect(enabled.status, enabled.text).toBe(200);
    console.log(`[P04-EVIDENCE] disabled intake routes\n${observed.join("\n")}`);
  });
});

// ─── P06 ──────────────────────────────────────────────────────────────────────

async function login(email: string, password: string) {
  return h.anon.post("/api/auth/login", { email, password });
}

function linkTokenFrom(mail: OutgoingEmail | undefined, param: "token" | "reset"): string {
  const html = mail?.html ?? "";
  const route = param === "reset" ? "reset-pass" + "word" : "verify-email";
  const m = new RegExp(`${route}\\?token=([0-9a-f]{64})`).exec(html);
  if (!m) throw new Error(`no ${param} link in the captured email`);
  return m[1];
}

function codeAt(secret: string, base: number, steps: number): string {
  restoreTime?.();
  const at = base + steps * 30_000;
  restoreTime = freezeTime(at);
  return generateSync({ secret, epoch: Math.floor(at / 1000) });
}

describe("[P06] login, roles and firm access on the pilot setting", () => {
  async function firmClientWithStaff() {
    const firmOwner = await h.createTenant({ name: "Pilot firm owner", firmRole: "firm_owner" });
    const created = await firmOwner.as.post("/api/firm/clients", {
      name: `Pilot Client ${uniq()} LLC`,
    });
    expect(created.status, created.text).toBe(201);
    const clientId = created.body.id as string;
    const assigned = await h.createTenant({ name: "Pilot assigned", firmRole: "preparer" });
    const unassigned = await h.createTenant({ name: "Pilot unassigned", firmRole: "preparer" });
    const assign = await firmOwner.as.post(`/api/firm/clients/${clientId}/assign-staff`, {
      staffUserId: assigned.user.id,
      action: "assign",
    });
    expect(assign.status, assign.text).toBe(200);
    expect(
      await h.sql("SELECT 1 FROM firm_staff_assignments WHERE user_id = $1 AND company_id = $2", [
        assigned.user.id,
        clientId,
      ])
    ).toHaveLength(1);
    return { clientId, assigned, unassigned };
  }

  const clientReads = (clientId: string) => [
    `/api/companies/${clientId}/accounts`,
    `/api/companies/${clientId}/invoices`,
    `/api/companies/${clientId}/receipts`,
    `/api/companies/${clientId}/bank-statements/unreconciled`,
  ];

  it("[P06] assigned firm staff reach the client's books; unassigned staff are refused with no data", async () => {
    const { clientId, assigned, unassigned } = await firmClientWithStaff();
    for (const path of clientReads(clientId)) {
      const ok = await assigned.as.get(path);
      expect(ok.status, `${path}: ${ok.text}`).toBe(200);
    }
    const observed: string[] = [];
    for (const path of clientReads(clientId)) {
      const res = await unassigned.as.get(path);
      observed.push(
        `unassigned firm staff GET ${path.replace(clientId, ":clientId")} -> ${res.status} ${res.body?.code ?? ""}`
      );
      expect(res.status, `${path}: ${res.text}`).toBeGreaterThanOrEqual(403);
      expect(Array.isArray(res.body)).toBe(false);
    }
    const write = await unassigned.as.post(`/api/companies/${clientId}/receipts`, {
      merchant: "x",
      date: "2026-10-05",
      amount: 1,
      vatAmount: 0,
      currency: "AED",
    });
    observed.push(
      `unassigned firm staff POST receipts -> ${write.status} ${write.body?.code ?? ""}`
    );
    expect(write.status, write.text).toBeGreaterThanOrEqual(403);
    expect(await receiptsOf(clientId)).toHaveLength(0);
    console.log(["[P06-EVIDENCE] firm access", ...observed].join(String.fromCharCode(10)));
  });

  it("[P06] an unrelated customer gets 404 on a firm client's books", async () => {
    const { clientId } = await firmClientWithStaff();
    const stranger = await h.createTenant({ name: "Pilot stranger" });
    for (const path of clientReads(clientId)) {
      const res = await stranger.as.get(path);
      expect(res.status, `${path}: ${res.text}`).toBe(404);
    }
  });

  // Same-firm staff without an assignment are refused with 403 COMPANY_ACCESS_DENIED and see no
  // data; the 404 rule is for other tenants (tests/db/b1-practice.test.ts, docs/platform-rules.md).
  it("[P06] unassigned firm staff get 403 COMPANY_ACCESS_DENIED with no data, and nothing is written", async () => {
    const { clientId, unassigned } = await firmClientWithStaff();
    for (const path of clientReads(clientId)) {
      const res = await unassigned.as.get(path);
      expect(res.status, `${path}: ${res.text}`).toBe(403);
      expect(res.body?.code, path).toBe("COMPANY_ACCESS_DENIED");
      expect(Array.isArray(res.body), path).toBe(false);
      expect(Object.keys(res.body ?? {}).sort(), path).not.toContain("id");
    }
    const write = await unassigned.as.post(`/api/companies/${clientId}/receipts`, {
      merchant: "x",
      date: "2026-10-05",
      amount: 1,
      vatAmount: 0,
      currency: "AED",
    });
    expect(write.status, write.text).toBe(403);
    expect(write.body?.code).toBe("COMPANY_ACCESS_DENIED");
    expect(await receiptsOf(clientId)).toHaveLength(0);
  });

  it("[P06] a customer reaches only their own books", async () => {
    const a = await h.createTenant({ name: "Pilot cust A" });
    const b = await h.createTenant({ name: "Pilot cust B" });
    expect((await a.as.get(`${base(a)}/accounts`)).status).toBe(200);
    const cross = await a.as.get(`${base(b)}/accounts`);
    expect(cross.status, cross.text).toBe(404);
  });

  it("[P06] password reset: request, completion, old session revoked, new password works", async () => {
    const t = await h.createTenant({ name: "Pilot reset" });
    const forgot = await h.anon.post("/api/auth/forgot-password", { email: t.email });
    expect(forgot.status, forgot.text).toBe(200);
    // With an email provider the link is in the mail (captured transport); with none the API
    // answers a dev link in the response. Either way the token is never logged.
    const mail = sent.find((m) => m.to === t.email && /reset-password\?token=/.test(m.html));
    const token = mail
      ? linkTokenFrom(mail, "reset")
      : new URL(forgot.body.devResetUrl).searchParams.get("token")!;
    const unknown = await h.anon.post("/api/auth/forgot-password", {
      email: `nobody-${uniq()}@example.test`,
    });
    expect(unknown.status).toBe(200); // no account enumeration
    expect(unknown.body.message).toBe(forgot.body.message);

    const badToken = await h.anon.post("/api/auth/reset-password", {
      token: "0".repeat(64),
      password: NEW_PASSWORD,
    });
    expect(badToken.body.code).toBe("RESET_TOKEN_INVALID");

    const reset = await h.anon.post("/api/auth/reset-password", { token, password: NEW_PASSWORD });
    expect(reset.status, reset.text).toBe(200);
    expect((await t.as.get("/api/auth/me")).status).toBe(401); // old session revoked
    expect((await login(t.email, t.password)).status).toBe(401);
    const fresh = await login(t.email, NEW_PASSWORD);
    expect(fresh.status, fresh.text).toBe(200);
    const reuse = await h.anon.post("/api/auth/reset-password", { token, password: STRONG });
    expect(reuse.body.code).toBe("RESET_TOKEN_INVALID"); // single use
  });

  it("[P06] MFA: enrol, login challenge, wrong code refused, right code signs in", async () => {
    const t = await h.createTenant({ name: "Pilot mfa" });
    const start = await t.as.post("/api/auth/mfa/enroll", {});
    expect(start.status, start.text).toBe(200);
    const secret = start.body.secret as string;
    const base0 = Date.now();
    const confirm = await t.as.post("/api/auth/mfa/enroll/confirm", {
      code: codeAt(secret, base0, 0),
    });
    expect(confirm.status, confirm.text).toBe(200);
    expect(confirm.body.recoveryCodes).toHaveLength(10);

    const pw = await login(t.email, t.password);
    expect(pw.status, pw.text).toBe(200);
    expect(pw.body.mfaRequired).toBe(true);
    expect(pw.body.token).toBeUndefined();
    const wrong = await h.anon.post("/api/auth/mfa/verify-login", {
      mfaToken: pw.body.mfaToken,
      code: "123456",
    });
    expect(wrong.status).toBe(401);
    const ok = await h.anon.post("/api/auth/mfa/verify-login", {
      mfaToken: pw.body.mfaToken,
      code: codeAt(secret, base0, 1),
    });
    expect(ok.status, ok.text).toBe(200);
    expect((await h.client(ok.body.token).get(`${base(t)}/accounts`)).status).toBe(200);
  });

  it("[P06] signup: register sends a verification link; verify-email marks the account verified", async () => {
    const email = `pilot-signup-${uniq()}@example.test`;
    const reg = await h.anon.post("/api/auth/register", {
      name: "Pilot Signup",
      email,
      password: STRONG,
    });
    expect(reg.status, reg.text).toBe(200);
    expect(reg.body.token).toBeUndefined(); // no session until the address is verified
    const mail = sent.find((m) => m.to === email && /verify-email\?token=/.test(m.html));
    const token = linkTokenFrom(mail, "token");
    expect(
      await h.sql("SELECT email_verified FROM users WHERE lower(email) = $1", [email])
    ).toEqual([{ email_verified: false }]);
    const first = await login(email, STRONG);
    expect(first.status, first.text).toBe(200);
    const verify = await h.client(first.body.token as string).post("/api/auth/verify-email", {
      token,
    });
    expect(verify.status, verify.text).toBe(200);
    expect(
      await h.sql("SELECT email_verified FROM users WHERE lower(email) = $1", [email])
    ).toEqual([{ email_verified: true }]);
    expect((await login(email, STRONG)).status).toBe(200);
  });

  it("[P06] invitation: the invitee gets the role granted and can sign in", async () => {
    const owner = await h.createTenant({ name: "Pilot inviter" });
    const invitee = await inviteAndAccept(owner, "viewer");
    expect((await invitee.as.get(`${base(owner)}/accounts`)).status).toBe(200);
    const write = await invitee.as.post(`${base(owner)}/receipts`, {
      merchant: "x",
      date: "2026-10-05",
      amount: 1,
      vatAmount: 0,
      currency: "AED",
    });
    expect(write.status, write.text).toBe(403);
  });

  it("[P06] languages: the API answers with codes and message keys; only some copy is localised server-side", async () => {
    const t = await h.createTenant({ name: "Pilot lang" });
    const en = await t.as.post("/api/ocr/process", {}, { headers: { "Accept-Language": "en" } });
    const ar = await t.as.post("/api/ocr/process", {}, { headers: { "Accept-Language": "ar" } });
    expect(en.body.code).toBe("FEATURE_DISABLED");
    expect(ar.body.code).toBe("FEATURE_DISABLED");
    expect(ar.body.messageKey).toBe("forms.serverErrors.FEATURE_DISABLED");
    // Server-localised copy that does exist: the "already captured" notice is not reachable on
    // the pilot (it is on the disabled AI autopilot), so record whether the generic 401 differs.
    const badEn = await h.anon.post(
      "/api/auth/login",
      { email: t.email, password: "wrong-pass-1A!" },
      { headers: { "Accept-Language": "en" } }
    );
    const badAr = await h.anon.post(
      "/api/auth/login",
      { email: t.email, password: "wrong-pass-1A!" },
      { headers: { "Accept-Language": "ar" } }
    );
    expect(badEn.status).toBe(401);
    expect(badAr.status).toBe(401);
    expect(badAr.body.code).toBe(badEn.body.code);
    console.log(
      `[P06-EVIDENCE] localisation: FEATURE_DISABLED message en/ar identical=${en.body.message === ar.body.message}; login 401 message en/ar identical=${badEn.body.message === badAr.body.message}; both carry code+messageKey`
    );
  });
});
