/**
 * Central security policy (W5-E), mounted once on /api right after companyRolePolicy:
 *
 *   1. Company MFA policy (R01-11): a company can require MFA for owners/admins or for all
 *      members. A member covered by the policy who has not enrolled gets 403
 *      MFA_ENROLLMENT_REQUIRED on that company's routes (account routes stay reachable so
 *      they can enrol).
 *   2. Step-up (R17-19): sensitive actions (team role change or removal, backup restore and download, platform-admin writes, API key
 *      creation, period unlock, security policy change) need a TOTP verification within
 *      MFA_STEP_UP_WINDOW_MINUTES when the caller has MFA enabled: 403
 *      MFA_STEP_UP_REQUIRED, recovered with POST /api/auth/mfa/step-up. Routes can also use
 *      the exported `requireRecentMfa()` directly.
 *   3. Email verification gating (R01-11): once the grace period has passed, unverified
 *      accounts cannot issue documents or invite users (403 EMAIL_VERIFICATION_REQUIRED).
 *      Only active while EMAIL_VERIFICATION_ENFORCE is on AND an email provider exists.
 *
 * Platform admins retain the support exemption from the company policy, but (R4-01) must have
 * MFA enrolled to use any admin-only route, and admin writes always need a recent verification. The company MFA policy covers NR staff
 * acting through authorized client access, including staff without a company membership.
 */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { sql } from "./sql";
import { createLogger } from "../../config/logger";
import { authenticateRequest } from "../../middleware/auth";
import {
  getCompanyRole,
  isSignedProviderCallback,
  resolveRequestCompany,
} from "../../middleware/companyRolePolicy";
import { canAccessFirmClient, resolveFirmContext } from "../firm/scope";
import { firmMfaTargetCompanies } from "./firm-mfa-targets";
import type { AppDatabase } from "../../db";
import { firmMfaRequirement, policyCoversFirmStaff, policyCoversRole } from "./firm-company-mfa";
export { policyCoversRole } from "./firm-company-mfa";
import { COMPANY_MFA_POLICIES, type CompanyMfaPolicy } from "../../../shared/schema";
import { emailVerificationConfig, mfaStepUpWindowMs } from "./config";
import { hasEmailProvider } from "../email.service";

const log = createLogger("security-policy");

// ─── Path rules ────────────────────────────────────────────────────────────

interface PathRule {
  methods: string[];
  pattern: string[];
  /** Optional body predicate (e.g. only status changes to "sent"). */
  when?: (req: Request) => boolean;
}

const rule = (methods: string, pattern: string, when?: PathRule["when"]): PathRule => ({
  methods: methods.split("|"),
  pattern: pattern.split("/"),
  when,
});

function segs(path: string): string[] {
  // Express matches literal route segments case-insensitively (same as companyRolePolicy).
  return path.split("?")[0].toLowerCase().split("/").filter(Boolean);
}

function matchSegs(pattern: string[], s: string[]): boolean {
  let i = 0;
  for (const tok of pattern) {
    if (tok === "**") return true;
    if (i >= s.length) return false;
    if (tok !== "*" && tok !== s[i]) return false;
    i++;
  }
  return i === s.length;
}

/**
 * Express routes a HEAD request to the matching GET handler, so a HEAD must meet every rule its
 * GET does (T-363): HEAD is compared as GET here instead of listing it on each read rule.
 */
export function matchRule(rules: readonly PathRule[], req: Request, path: string): boolean {
  const s = segs(path);
  const method = req.method.toUpperCase() === "HEAD" ? "GET" : req.method.toUpperCase();
  return rules.some(
    (r) => r.methods.includes(method) && matchSegs(r.pattern, s) && (!r.when || r.when(req))
  );
}

/** Sensitive actions that need a recent MFA verification (paths relative to /api). */
export const STEP_UP_RULES: readonly PathRule[] = [
  rule("PUT|PATCH", "companies/*/team/*"),
  // T-251: member removal, full company backup download, and every platform-admin write.
  rule("DELETE", "companies/*/team/*"),
  rule("GET", "backups/*/download"),
  rule("POST|PUT|PATCH|DELETE", "admin/**"),
  rule("POST", "backups/*/restore"),
  rule("POST", "companies/*/api-keys"),
  rule("POST", "companies/*/period-lock/unlock"),
  rule("POST", "period-lock/unlock"),
  rule("PUT", "companies/*/security/policy"),
  // R4-01: the other platform-admin-only surfaces step up like /admin/**.
  rule("POST|PUT|PATCH|DELETE", "internal/**"),
  rule("POST", "exchange-rates"),
  rule("POST", "exchange-rates/fta/bulk"),
  rule("POST", "exchange-rates/feed/run"),
  rule("POST", "exchange-rates/import-csv"),
];

/**
 * R4-01: routes only a platform admin may use (reads and writes), mirroring every route behind
 * `adminMiddleware`. Documentation/audit table: the MFA enrolment requirement now applies to a
 * platform admin on every non-exempt route (see securityPolicyMiddleware); writes here also need a
 * recent verification (STEP_UP_RULES).
 */
export const PLATFORM_ADMIN_RULES: readonly PathRule[] = [
  rule("GET|POST|PUT|PATCH|DELETE", "admin/**"),
  rule("GET|POST|PUT|PATCH|DELETE", "internal/**"),
  rule("POST", "exchange-rates"),
  rule("POST", "exchange-rates/fta/bulk"),
  rule("GET", "exchange-rates/feed/status"),
  rule("POST", "exchange-rates/feed/run"),
  rule("POST", "exchange-rates/import-csv"),
  rule("GET", "analytics/dashboard"),
  rule("GET", "analytics/feature-usage"),
];

/** A recurring-invoice create that will email each generated invoice (PATCH is gated in the handler on the effective state). */
const autoSendRequested = (req: Request) =>
  (req.body as { autoSend?: unknown } | undefined)?.autoSend === true;

const ISSUE_STATUSES = new Set(["sent", "issued", "approved"]);

/**
 * Document issue and invitation actions gated on email verification.
 *
 * This is a path list: a new route that emails a caller-supplied address needs a rule here.
 * Scheduler-driven sends (the hourly dunning job and scheduled report delivery) are not covered
 * by it; that is a known gap, ticketed separately (T-361). That includes recurring autoSend
 * invoice generation by the scheduler.
 *
 * Recurring-invoice PATCH and toggle are not listed: the handlers gate on the template's effective
 * autoSend (body merged over the stored row) through `emailVerificationRefusal`.
 */
export const VERIFIED_EMAIL_RULES: readonly PathRule[] = [
  rule("POST", "companies/*/team/invite"),
  rule("POST", "companies/*/team/invitations/*/resend"),
  rule("PATCH|PUT", "invoices/*/status", (req) =>
    ISSUE_STATUSES.has(String((req.body as { status?: unknown } | undefined)?.status ?? ""))
  ),
  rule("POST", "invoices/*/post"),
  rule("POST", "invoices/*/einvoice/submit"),
  rule("POST", "invoices/*/einvoice/resubmit"),
  rule("POST", "invoices/*/einvoice/confirm-environment"),
  rule("POST", "invoices/*/einvoice/link"),
  rule("POST", "credit-notes/*/issue"),
  rule("POST", "companies/*/invoices/*/send-email"),
  // T-355: every other route that emails a caller-supplied address in the company's name.
  rule("POST", "quotes/*/send-email"),
  rule("POST", "companies/*/invoices/*/send-reminder"),
  rule("POST", "purchase-orders/*/send"),
  rule("POST", "companies/*/customer-statements/*/email"),
  rule("POST", "companies/*/einvoicing/approver-links"),
  // STEP5: inviting a customer to the portal sends email in the company's name.
  rule("POST", "companies/*/customer-contacts/*/portal-invitations"),
  rule("POST", "companies/*/portal-invitations/bulk"),
  rule("POST", "companies/*/portal-invitations/*/resend"),
  rule("POST", "chasing/bulk-send/*"),
  rule("POST", "companies/*/report-delivery/subscriptions/*/queue"),
  rule("POST", "companies/*/report-delivery/runs/*/retry"),
  rule("POST", "companies/*/recurring-invoices", autoSendRequested),
  rule("POST", "payroll-runs/*/payslips/email"),
  rule("POST", "companies/*/reminders/run"),
];

/**
 * T-1068: credentials that outlive a password reset or an OAuth link are not offered to an account
 * whose mailbox is unproven, with no grace period. The only condition besides the verified flag is
 * that an email provider is configured (so the link can be sent): EMAIL_VERIFICATION_ENFORCE does
 * not switch this off. Nothing else is stricter. MFA enrolment has the same gate in its route.
 * A user who must enrol MFA by company policy can still verify first: /auth/* (resend and
 * verify-email included) is exempt from the MFA policy.
 */
export const VERIFIED_NOW_EMAIL_RULES: readonly PathRule[] = [
  rule("POST", "companies/*/api-keys"),
  rule("POST", "companies/*/webhooks"),
  // Routes that give someone else access to the company or the practice.
  rule("POST", "companies/*/team/invite"),
  rule("POST", "companies/*/team/invitations/*/resend"),
  rule("POST", "companies/*/customer-contacts/*/portal-invitations"),
  rule("POST", "companies/*/portal-invitations/bulk"),
  rule("POST", "companies/*/portal-invitations/*/resend"),
  rule("POST", "firm/client-links"),
  rule("POST", "firm/member-invitations"),
];

/** The 403 body when an unverified account asks for a credential that needs a proven mailbox, else null. */
export function emailVerifiedNowBody(user: { emailVerified: boolean; createdAt: Date | string }) {
  if (user.emailVerified || !hasEmailProvider()) return null;
  const state = emailVerificationState(user);
  return {
    ...emailVerificationRequiredBody(state),
    message:
      "Verify your email address first. Request a verification link in Security settings, then try again.",
    code: "EMAIL_VERIFICATION_REQUIRED_FIRST",
  };
}

/** Never subject to the company MFA policy (so a covered user can still enrol). */
const MFA_POLICY_EXEMPT_PREFIXES = ["auth", "csrf-token", "health", "version"];

// ─── Company policy store ──────────────────────────────────────────────────

const POLICY_TTL_MS = 30_000;
const policyCache = new Map<string, { value: CompanyMfaPolicy; at: number }>();

export function isCompanyMfaPolicy(v: unknown): v is CompanyMfaPolicy {
  return typeof v === "string" && (COMPANY_MFA_POLICIES as readonly string[]).includes(v);
}

export async function getCompanyMfaPolicy(companyId: string): Promise<CompanyMfaPolicy> {
  const hit = policyCache.get(companyId);
  if (hit && Date.now() - hit.at < POLICY_TTL_MS) return hit.value;
  const { rows } = await sql<{ require_mfa: string }>(
    `SELECT require_mfa FROM company_security_policies WHERE company_id = $1`,
    [companyId]
  );
  const value = isCompanyMfaPolicy(rows[0]?.require_mfa) ? rows[0].require_mfa : "none";
  policyCache.set(companyId, { value, at: Date.now() });
  return value;
}

export async function setCompanyMfaPolicy(
  companyId: string,
  requireMfa: CompanyMfaPolicy,
  updatedBy: string
): Promise<void> {
  await sql(
    `INSERT INTO company_security_policies (company_id, require_mfa, updated_by, updated_at)
     VALUES ($1, $2, $3, now())
     ON CONFLICT (company_id) DO UPDATE
       SET require_mfa = EXCLUDED.require_mfa, updated_by = EXCLUDED.updated_by, updated_at = now()`,
    [companyId, requireMfa, updatedBy]
  );
  policyCache.set(companyId, { value: requireMfa, at: Date.now() });
}

/** `details.policy` of an MFA_ENROLLMENT_REQUIRED refusal that comes from the platform-admin rule. */
const PLATFORM_ADMIN_POLICY = "platform_admin";

function sendMfaEnrollmentRequired(
  res: Response,
  requirement: { companyId: string | null; policy: string }
) {
  res.status(403).json({
    message:
      requirement.policy === PLATFORM_ADMIN_POLICY
        ? "Platform administrators must turn on two-factor authentication. Set it up in Security settings."
        : "This company requires two-factor authentication. Set it up in Security settings.",
    code: "MFA_ENROLLMENT_REQUIRED",
    details: { ...requirement, setupUrl: "/settings/security" },
  });
}

/** Check enrollment against the same authorized targets a firm handler will act on. */
export async function requireFirmCompanyMfa(
  user: Express.User,
  res: Response,
  companyIds: string[],
  exec?: Pick<AppDatabase, "execute">
): Promise<boolean> {
  if (user.isAdmin === true || companyIds.length === 0) return true;
  const requirement = await firmMfaRequirement(companyIds, user, exec);
  if (!requirement) return true;
  sendMfaEnrollmentRequired(res, requirement);
  return false;
}

async function companyMfaRequirement(req: Request, user: Express.User) {
  if (segs(req.path)[0]?.toLowerCase() === "firm") {
    return firmMfaRequirement(await firmMfaTargetCompanies(req, user, { preDispatch: true }), user);
  }
  const companyId = await resolveRequestCompany(req, req.path);
  if (!companyId) return undefined;
  const policy = await getCompanyMfaPolicy(companyId);
  if (policy === "none") return undefined;
  const membership = await getCompanyRole(user.id, companyId);
  if (policyCoversRole(policy, membership)) return { companyId, policy };
  if (policyCoversFirmStaff(policy, user.firmRole)) {
    const ctx = await resolveFirmContext(user);
    if (ctx && (await canAccessFirmClient(ctx, companyId))) return { companyId, policy };
  }
}

// ─── Per-user state ────────────────────────────────────────────────────────

interface UserSecurityRow {
  mfa_enabled: boolean;
  email_verified: boolean;
  created_at: Date;
}

async function loadUserSecurity(userId: string): Promise<UserSecurityRow | null> {
  const { rows } = await sql<UserSecurityRow>(
    `SELECT mfa_enabled, email_verified, created_at FROM users WHERE id = $1`,
    [userId]
  );
  return rows[0] ?? null;
}

/**
 * Accounts that existed before email verification shipped get the full grace period
 * from the rollout date rather than being restricted on deploy.
 */
export const EMAIL_VERIFICATION_ROLLOUT_AT = new Date("2026-11-15T00:00:00Z");

export interface EmailVerificationState {
  verified: boolean;
  enforced: boolean;
  providerConfigured: boolean;
  graceDays: number;
  graceEndsAt: string | null;
  /** True when issuing documents / inviting is currently blocked. */
  restricted: boolean;
}

export function emailVerificationState(
  user: { emailVerified: boolean; createdAt: Date | string },
  now: Date = new Date()
): EmailVerificationState {
  const cfg = emailVerificationConfig();
  const created = new Date(user.createdAt);
  const start = created > EMAIL_VERIFICATION_ROLLOUT_AT ? created : EMAIL_VERIFICATION_ROLLOUT_AT;
  const graceEnds = new Date(start.getTime() + cfg.graceDays * 24 * 60 * 60 * 1000);
  const restricted = cfg.enforced && !user.emailVerified && now >= graceEnds;
  return {
    verified: user.emailVerified,
    enforced: cfg.enforced,
    providerConfigured: cfg.providerConfigured,
    graceDays: cfg.graceDays,
    graceEndsAt: user.emailVerified ? null : graceEnds.toISOString(),
    restricted,
  };
}

/** The 403 body for a restricted (unverified, past grace) account. */
export function emailVerificationRequiredBody(state: EmailVerificationState) {
  return {
    message:
      "Verify your email address to issue documents or invite people. We sent you a link; you can request a new one in Security settings.",
    code: "EMAIL_VERIFICATION_REQUIRED",
    details: { graceEndsAt: state.graceEndsAt, resendUrl: "/api/auth/verify-email/resend" },
  };
}

/** The refusal body when this user is restricted, else null. For handlers that gate on stored state. */
export async function emailVerificationRefusal(userId: string) {
  const sec = await loadUserSecurity(userId);
  if (!sec) return null;
  const state = emailVerificationState({
    emailVerified: sec.email_verified,
    createdAt: sec.created_at,
  });
  return state.restricted ? emailVerificationRequiredBody(state) : null;
}

// ─── Step-up ───────────────────────────────────────────────────────────────

/** MFA verification time (epoch ms) carried by the request's access token, if any. */
export function requestMfaAt(req: Request): number | null {
  const v = req.authMfaAt;
  return typeof v === "number" && Number.isFinite(v) ? v : null;
}

export function hasRecentMfa(req: Request, windowMs = mfaStepUpWindowMs()): boolean {
  const at = requestMfaAt(req);
  return at !== null && Date.now() - at <= windowMs;
}

function stepUpRequired(res: Response): void {
  res.status(403).json({
    message: "Confirm this action with your authenticator code.",
    code: "MFA_STEP_UP_REQUIRED",
    details: { stepUpUrl: "/api/auth/mfa/step-up", windowMinutes: mfaStepUpWindowMs() / 60_000 },
  });
}

/**
 * Route-level guard: `router.post(path, authMiddleware, requireRecentMfa(), handler)`.
 * Callers with MFA enabled must have verified a code within the step-up window. Callers
 * without MFA pass (unless a company policy forces enrolment, enforced centrally).
 */
export function requireRecentMfa(windowMs?: number): RequestHandler {
  return (req: Request, res: Response, next: NextFunction) => {
    (async () => {
      if (!req.user) {
        res.status(401).json({ message: "Authentication required", code: "AUTH_REQUIRED" });
        return;
      }
      const sec = await loadUserSecurity(req.user.id);
      if (sec?.mfa_enabled && !hasRecentMfa(req, windowMs)) return stepUpRequired(res);
      next();
    })().catch(next);
  };
}

// ─── Central middleware ────────────────────────────────────────────────────

export async function securityPolicyMiddleware(
  req: Request,
  res: Response,
  next: NextFunction
): Promise<void> {
  try {
    const path = req.path;
    const s = segs(path);
    if (
      s.length === 0 ||
      MFA_POLICY_EXEMPT_PREFIXES.includes(s[0]) ||
      isSignedProviderCallback(req.method, path)
    )
      return next();

    const stepUp = matchRule(STEP_UP_RULES, req, path);
    const verifiedEmail = matchRule(VERIFIED_EMAIL_RULES, req, path);
    const verifiedNow = matchRule(VERIFIED_NOW_EMAIL_RULES, req, path);
    const companyScoped = s[0] === "companies" && !!s[1];
    const needsPolicy = stepUp || verifiedEmail || verifiedNow || companyScoped || !!s[1];

    // R4-01 (owner decision): platform admins are checked on every non-exempt route, so a lookup
    // happens for single-segment paths too; non-admins on those paths skip the rest as before.
    const auth = await authenticateRequest(req);
    if (!auth || "code" in auth) return next(); // the route answers 401
    const user = auth.user;
    if (!needsPolicy && user.isAdmin !== true) return next();
    req.authMfaAt = auth.mfaAt ?? null;
    const sec = await loadUserSecurity(user.id);
    if (!sec) return next();

    // 0. R4-01: a platform admin without MFA is refused on every non-exempt route (cross-tenant
    // reach via /companies/:id/** and firm routes, not only admin-only routes). /auth/*, the CSRF
    // token and health/version stay exempt (above) so the admin can enrol. Admin-only writes then
    // need a fresh verification through the step-up rules below.
    if (user.isAdmin === true && !sec.mfa_enabled) {
      sendMfaEnrollmentRequired(res, { companyId: null, policy: PLATFORM_ADMIN_POLICY });
      return;
    }

    // 1. Company MFA policy.
    if (!sec.mfa_enabled && user.isAdmin !== true) {
      const requirement = await companyMfaRequirement(req, user);
      if (requirement) {
        sendMfaEnrollmentRequired(res, requirement);
        return;
      }
    }

    // 2. Step-up for sensitive actions.
    if (stepUp && sec.mfa_enabled && !hasRecentMfa(req)) return stepUpRequired(res);

    // 3. Email verification gating.
    if (verifiedEmail) {
      const state = emailVerificationState({
        emailVerified: sec.email_verified,
        createdAt: sec.created_at,
      });
      if (state.restricted) {
        res.status(403).json(emailVerificationRequiredBody(state));
        return;
      }
    }
    if (verifiedNow) {
      const body = emailVerifiedNowBody({
        emailVerified: sec.email_verified,
        createdAt: sec.created_at,
      });
      if (body) {
        res.status(403).json(body);
        return;
      }
    }
    next();
  } catch (err) {
    log.error({ requestId: req.id }, "security policy check failed");
    next(err);
  }
}
