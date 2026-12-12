import { supportEmail } from "../../shared/marketing-brand";
import { portalAccountsForUser } from "../services/portal-access.service";
import { disabledFeatureIds } from "../config/pilot-exclusions";
import type { NextFunction, Request, Response } from "express";
import { Router } from "express";
import type { Express } from "express";
import bcrypt from "bcryptjs";
import { randomBytes, createHash, createHmac, randomUUID } from "crypto";
import { z } from "zod";

import { storage } from "../storage";
import { errorCode, errorProperty } from "../errors";
import { getEnv, isDevCredentialExposureAllowed, isProduction } from "../config/env";
import { notificationCopy } from "../../shared/server-copy";
import {
  authMiddleware,
  clearAuthenticationCache,
  generateMfaPendingToken,
  generateToken,
  generateRefreshToken,
  verifyMfaPendingToken,
  verifyRefreshToken,
  verifySignedToken,
  authenticateRequest,
  getAuthenticatedToken,
  REFRESH_TOKEN_TTL_MS,
} from "../middleware/auth";
import {
  ACCESS_TOKEN_TTL_SECONDS,
  accessCookieName,
  clearAuthCookies,
  getRefreshTokenFromRequest,
  parseCookieHeader,
  setAuthCookies,
} from "../services/auth-cookies.service";
import { authCookieBaseOptions } from "../config/cookies";
import {
  beginEnrollment,
  confirmEnrollment,
  disableMfa,
  isMfaEnabled,
  mfaStatus,
  regenerateRecoveryCodes,
  verifySecondFactor,
} from "../services/mfa.service";
import { verifyCaptcha, captchaStatus } from "../services/security/captcha";
import {
  BREACHED_PASSWORD_MESSAGE,
  breachedPasswordStatus,
  checkBreachedPassword,
} from "../services/security/breached-password";
import {
  consumeVerificationToken,
  peekVerificationToken,
  sendVerificationEmail,
} from "../services/security/email-verification";
import {
  emailVerificationState,
  emailVerifiedNowBody,
  getCompanyMfaPolicy,
  policyCoversRole,
} from "../services/security/policy";
import { recordLoginSuccess, recordSecurityEvent } from "../services/security/security-events";
import { normalizeCompanyRole } from "../../shared/permissions";
import {
  blacklistToken,
  createRefreshSession,
  getRefreshSession,
  hashToken,
  isTokenBlacklisted,
  listActiveSessions,
  revokeAllUserTokens,
  revokeRefreshSession,
  rotateRefreshSession,
} from "../services/auth-tokens.service";
import { hasEmailProvider, sendEmail, sendPasswordResetEmail } from "../services/email.service";
import { sendLockoutEmail, type LockoutSurface } from "../services/lockout-email";
import { asyncHandler } from "../middleware/errorHandler";
import { validate } from "../middleware/validate";
import { ensureFreeSubscription } from "../middleware/featureGate";
import { strictBody } from "../http/strict-body";
import { parsedBody } from "../http/parsed-body";
import { forgotPasswordSchema, resetPasswordSchema, trnSchema } from "../../shared/validators";
import { zEmail, zText, zUuid } from "../../shared/validators/primitives";
import {
  parseSignupPlanFromPath,
  signupPlanFields,
  type SignupPlanChoice,
} from "../../shared/validators/plans";
import { activateReferralsOnVerification, recordSignupReferral } from "../services/referral-signup";
import {
  freezeTrialEnd,
  readChoiceForUser,
  recordPlanChoice,
} from "../services/billing/plan-choice";
import { getCapability } from "../../shared/capabilities";
import type { User } from "../../shared/schema";
import { createDefaultAccountsForCompany } from "../defaultChartOfAccounts";
import { createLogger } from "../config/logger";
import { isPlaceholderPasswordHash, passwordPolicySchema } from "../auth";
import {
  changePasswordIfHashUnchanged,
  resetUnverifiedAccountAndLink,
} from "../services/oauth-prehijack";
import {
  buildLockoutTracker,
  clientIp,
  credentialKey,
  type LockoutStatus,
} from "../middleware/rateLimit";
import {
  consumeOAuthState,
  createOAuthAuthorizationUrl,
  extractOAuthSignupLocale,
  withOAuthSignupLocale,
  withOAuthSignupReferral,
  extractOAuthSignupReferral,
  exchangeOAuthCallback,
  frontendBaseUrl,
  getAuthIdentity,
  getOAuthProviderInfo,
  getUserByNormalizedOAuthEmail,
  hasOAuthMailboxProof,
  isOAuthProviderId,
  linkAuthIdentity,
  markOAuthLogin,
  oauthCallbackFailureUrl,
  oauthCallbackMfaUrl,
  oauthCallbackSuccessUrl,
  oauthRedirectUri,
  OAUTH_STATE_TTL_MS,
  OAuthIdentityError,
  type OAuthIdentityProfile,
} from "../services/oauth.service";
import { afterUnverifiedScrub } from "../services/unverified-account-recovery";
import type { UnverifiedScrubResult } from "../services/unverified-account-scrub";
import {
  consumeMicrosoftMailboxChallenge,
  OAUTH_MAILBOX_TTL_MS,
  startMicrosoftMailboxChallenge,
} from "../services/oauth-mailbox.service";

const log = createLogger("auth");

function publicUser(user: Record<string, unknown>) {
  const {
    passwordHash: _passwordHash,
    password: _password,
    tokenVersion: _tokenVersion,
    ...safeUser
  } = user;
  return safeUser;
}

/** httpOnly cookie carrying the MFA-pending token after a social sign-in. */
function mfaPendingCookie(): string {
  return isProduction() ? "__Host-muhasib-mfa" : "muhasib-mfa";
}

function microsoftCookie(step: "mailbox"): string {
  return `${isProduction() ? "__Host-" : ""}muhasib-microsoft-${step}`;
}

/** The browser-bound OAuth state cookie of a provider (every provider has one). */
function oauthStateCookie(provider: string): string {
  return `${isProduction() ? "__Host-" : ""}muhasib-${provider}-state`;
}

function oauthBrowserProof(provider: string, state: string): string {
  return createHmac("sha256", getEnv().SESSION_SECRET)
    .update(`${provider}-browser:${state}`)
    .digest("hex");
}

function readCookie(req: Request, name: string): string | null {
  const value = parseCookieHeader(req.headers.cookie)[name];
  return value ? value : null;
}

/** Companies (id + policy) whose MFA policy covers this user's role while they lack MFA. */
async function companiesRequiringMfa(userId: string): Promise<string[]> {
  const companies = await storage.getCompaniesByUserId(userId);
  const out: string[] = [];
  for (const c of companies) {
    const policy = await getCompanyMfaPolicy(c.id);
    if (policy === "none") continue;
    const membership = await storage.getUserRole(c.id, userId);
    if (policyCoversRole(policy, membership ? normalizeCompanyRole(membership.role) : null)) {
      out.push(c.id);
    }
  }
  return out;
}

// =============================================
// Sessions and tokens
// =============================================

interface TokenUser {
  id: string;
  email: string;
  isAdmin?: boolean;
  userType?: string;
  firmRole?: string | null;
  tokenVersion?: number | null;
}

function sessionMeta(req: Request) {
  return { userAgent: req.get("user-agent") ?? null, ipAddress: clientIp(req) };
}

/**
 * Start a new device session: one refresh_sessions row, an access token and
 * a refresh token that both carry its id (`sid`) and the user's current
 * token version (`tv`).
 */
export async function issueAuthTokens(
  req: Request,
  res: Response,
  user: TokenUser,
  opts: { mfaAt?: number | null } = {}
) {
  const sessionId = randomUUID();
  const claims = { mfaAt: opts.mfaAt ?? null };
  const refreshToken = generateRefreshToken(user, sessionId, claims);
  await createRefreshSession(
    user.id,
    refreshToken,
    new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
    sessionMeta(req),
    sessionId
  );
  const token = generateToken(user, sessionId, claims);
  setAuthCookies(res, token, refreshToken);
  return { token, refreshToken, sessionId };
}

/** Account-level security event (tamper-evident audit chain; see security-events.ts). */
async function auditSecurityEvent(
  req: Request,
  action: string,
  userId: string | null,
  details: Record<string, unknown>
): Promise<void> {
  await recordSecurityEvent(req, { action, userId, resourceType: "user", details });
}

/** The counts and the memberships to review that go into a security event. */
function scrubSummary(r: UnverifiedScrubResult): Record<string, unknown> {
  return {
    apiKeysSuspended: r.apiKeysSuspended,
    webhooksSuspended: r.webhooksSuspended,
    reportSubscriptionsSuspended: r.reportSubscriptionsSuspended,
    invitationsRevoked: r.invitationsRevoked,
    identitiesRemoved: r.identitiesRemoved,
    membershipsToReview: r.membershipsToReview,
    mfaCleared: r.mfaCleared,
  };
}

function captchaFailure(res: Response, reason: string) {
  return res.status(400).json({
    message: "Please complete the bot check and try again.",
    code: "CAPTCHA_FAILED",
    details: { reason },
  });
}

async function refuseBreachedPassword(res: Response, password: string): Promise<boolean> {
  const verdict = await checkBreachedPassword(password);
  if (!verdict.breached) return false;
  res.status(400).json({
    message: BREACHED_PASSWORD_MESSAGE,
    code: "PASSWORD_BREACHED",
    details: { source: verdict.source },
  });
  return true;
}

async function createOAuthCustomer(
  req: Request,
  profile: OAuthIdentityProfile,
  signupPlan: SignupPlanChoice | null = null,
  locale: "en" | "ar" = "en"
) {
  const passwordHash = await bcrypt.hash(randomBytes(32).toString("hex"), 10);
  const user = await storage.createUser({
    name: profile.name,
    email: profile.email,
    userType: "customer",
    isAdmin: false,
    passwordHash,
    emailVerified: hasOAuthMailboxProof(profile),
    avatarUrl: profile.picture,
  } as unknown as Parameters<typeof storage.createUser>[0]);
  const company = await provisionCustomerCompany(user.id, `${profile.name}'s Company`, {
    locale,
  });
  await freezeTrialEnd(company.id);
  if (signupPlan) {
    await recordPlanChoice(company.id, signupPlan, { userId: user.id, req });
  }
  return user;
}

async function resolveOAuthUser(
  req: Request,
  profile: OAuthIdentityProfile,
  signupPlan: SignupPlanChoice | null = null,
  expectedUserId?: string | null,
  locale: "en" | "ar" = "en",
  referralCode?: string
): Promise<{ user: User; mode: "existing_identity" | "linked_existing" | "created_customer" }> {
  // Legacy Microsoft links may have been marked verified without a verified email claim.
  if (profile.provider === "microsoft" && !hasOAuthMailboxProof(profile)) {
    throw new OAuthIdentityError("Microsoft sign-in requires mailbox proof");
  }
  const identity = await getAuthIdentity(profile);
  if (identity) {
    if (expectedUserId !== undefined && identity.userId !== expectedUserId) {
      throw new OAuthIdentityError("OAuth account changed during mailbox verification");
    }
    const user = await markOAuthLogin(identity.userId, profile);
    return { user, mode: "existing_identity" };
  }

  const existingUser = await getUserByNormalizedOAuthEmail(profile.email);
  if (expectedUserId !== undefined && (existingUser?.id ?? null) !== expectedUserId) {
    throw new OAuthIdentityError("OAuth account changed during mailbox verification");
  }
  if (existingUser) {
    if (!hasOAuthMailboxProof(profile)) {
      throw new OAuthIdentityError(
        "A verified provider email is required to link an existing account"
      );
    }
    if (!existingUser.emailVerified) {
      // T-572: an unverified row may have been pre-registered by someone who does not own the
      // mailbox. The provider just proved it, so run the shared account-recovery cleanup (new
      // password, sessions, pending invitations, reversible suspension of keys and webhooks) and
      // link in one locked transaction. MFA and memberships stay.
      const reset = await resetUnverifiedAccountAndLink(
        existingUser.id,
        profile,
        await bcrypt.hash(randomBytes(32).toString("hex"), 10)
      );
      if (reset.reset) {
        await auditSecurityEvent(req, "auth.oauth_link_unverified_reset", existingUser.id, {
          provider: profile.provider,
          ...scrubSummary(reset),
        });
      }
    } else {
      await linkAuthIdentity(existingUser.id, profile);
    }
    const user = await markOAuthLogin(existingUser.id, profile);
    return { user, mode: "linked_existing" };
  }

  const createdUser = await createOAuthCustomer(req, profile, signupPlan, locale);
  await linkAuthIdentity(createdUser.id, profile);
  const user = await markOAuthLogin(createdUser.id, profile);
  // T-046: only after the identity is linked, so a failed link leaves no counted referral or
  // notification. Same capture as the password sign-up; never throws.
  await recordSignupReferral(referralCode, { id: user.id, email: user.email });
  return { user, mode: "created_customer" };
}

async function completeOAuthSignIn(
  req: Request,
  res: Response,
  profile: OAuthIdentityProfile,
  nextPath: string,
  expectedUserId?: string | null
): Promise<string> {
  // The owner's signup language rides on next_path; strip it before redirecting.
  const carried = extractOAuthSignupLocale(nextPath);
  const referral = extractOAuthSignupReferral(carried.nextPath);
  nextPath = referral.nextPath;
  const { user, mode } = await resolveOAuthUser(
    req,
    profile,
    parseSignupPlanFromPath(nextPath),
    expectedUserId,
    carried.locale,
    referral.referralCode
  );
  if (await isMfaEnabled(user.id)) {
    clearAuthCookies(res);
    res.cookie(mfaPendingCookie(), generateMfaPendingToken(user), {
      ...authCookieBaseOptions(),
      maxAge: 5 * 60 * 1000,
    });
    return oauthCallbackMfaUrl(nextPath);
  }
  await issueAuthTokens(req, res, user);
  await recordLoginSuccess(req, user, { method: "oauth", provider: profile.provider, mode });
  log.info({ provider: profile.provider, userId: user.id, mode }, "OAuth login completed");
  return oauthCallbackSuccessUrl(nextPath);
}

function callbackUrlFromRequest(req: Request, provider: "google" | "microsoft"): URL {
  const url = new URL(oauthRedirectUri(req, provider));
  for (const [key, value] of Object.entries(req.query)) {
    if (Array.isArray(value)) {
      for (const entry of value) {
        if (typeof entry === "string") url.searchParams.append(key, entry);
      }
    } else if (typeof value === "string") {
      url.searchParams.set(key, value);
    }
  }
  return url;
}

// =============================================
// Helpers (migrated from monolith routes.ts)
// =============================================

/**
 * Seed Chart of Accounts for a newly created company.
 */
async function seedChartOfAccounts(
  companyId: string
): Promise<{ created: number; alreadyExisted: boolean }> {
  const hasAccounts = await storage.companyHasAccounts(companyId);
  if (hasAccounts) {
    log.info({ companyId }, "Company already has accounts, skipping seed");
    return { created: 0, alreadyExisted: true };
  }

  const defaultAccounts = createDefaultAccountsForCompany(companyId);

  try {
    const createdAccounts = await storage.createBulkAccounts(
      defaultAccounts as Parameters<typeof storage.createBulkAccounts>[0]
    );
    log.info({ companyId, count: createdAccounts.length }, "Seeded chart of accounts");
    return { created: createdAccounts.length, alreadyExisted: false };
  } catch (error) {
    if ((error as Error).message?.includes("PARTIAL_INSERT")) {
      log.error({ companyId, message: (error as Error).message }, "Partial COA insert detected");
      throw new Error(
        "PARTIAL_CHART: Chart of Accounts partially created due to race condition. Please contact support."
      );
    }
    throw error;
  }
}

/** Company + owner membership + chart of accounts + trial state for a new customer. */
async function provisionCustomerCompany(
  userId: string,
  companyName: string,
  extra: { trnVatNumber?: string; locale?: "en" | "ar" } = {}
) {
  const company = await storage.createCompany({
    name: companyName,
    baseCurrency: "AED",
    locale: extra.locale === "ar" ? "ar" : "en",
    companyType: "customer", // Self-signup companies are customer type (not managed by NR)
    ...(extra.trnVatNumber ? { trnVatNumber: extra.trnVatNumber } : {}),
  } as Parameters<typeof storage.createCompany>[0]);

  await storage.createCompanyUser({ companyId: company.id, userId, role: "owner" });
  await seedChartOfAccounts(company.id);

  // S5: the Free row is created by the companies INSERT trigger (migration 0113);
  // ensureFreeSubscription is idempotent, so this never creates a second row.
  await ensureFreeSubscription(company.id);
  return company;
}

function isUniqueViolation(err: unknown): boolean {
  return errorCode(err) === "23505" || errorCode(errorProperty(err, "cause")) === "23505";
}

// ─── Request schemas ──────────────────────────────────────────────────────

const registerBodySchema = z.object({
  name: zText(100, { min: 1 }),
  email: zEmail,
  password: passwordPolicySchema,
  companyName: zText(200).optional(),
  trn: trnSchema.optional(),
  phone: zText(40).optional(),
  /** Language the owner signed up in; becomes the company's default locale. */
  locale: z.enum(["en", "ar"]).optional(),
  /** Cloudflare Turnstile token; required only when TURNSTILE_SECRET_KEY is set. */
  captchaToken: z.string().max(4096).optional(),
  /** T-028: `?ref=` code carried from the register page; validated server-side, never trusted. */
  referralCode: z.string().trim().max(64).optional(),
  /** STEP4: plan chosen on the sign-up plan step (recorded for after the trial, never a gate). */
  ...signupPlanFields,
});
type RegisterBody = z.output<typeof registerBodySchema>;

const loginBodySchema = z.object({
  email: z.string().max(320),
  password: z.string().max(1024),
});

const mfaCodeSchema = z.string().trim().min(6).max(32);
const mfaVerifyLoginSchema = z.object({
  /** Omitted after social sign-in: the pending token is then in the MFA cookie. */
  mfaToken: z.string().min(1).max(4096).optional(),
  code: mfaCodeSchema,
});
const mfaCodeBodySchema = z.object({ code: mfaCodeSchema });
const mfaDisableSchema = z.object({
  password: z.string().min(1).max(1024),
  code: mfaCodeSchema,
});
const verifyEmailSchema = z.object({ token: z.string().min(1).max(256) });
const microsoftMailboxSchema = z.object({ code: z.string().regex(/^[0-9]{8}$/) });
const loginHistoryQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(200).optional(),
});

const changePasswordBodySchema = z.object({
  currentPassword: z.string().min(1).max(1024),
  newPassword: passwordPolicySchema,
});

const acceptAdminInvitationSchema = z.object({
  name: zText(100, { min: 1 }),
  password: passwordPolicySchema,
});

/**
 * R17-14 / W5-E: registration answers byte-for-byte the same way whether or not the
 * email is already registered: 200 with this body and no session. A new address gets a
 * verification link; an existing address gets a "someone tried to register" notice. The
 * client then signs in with the password it just chose (unverified accounts can sign in;
 * see policy.ts for the grace-period gating), so the response itself is no oracle.
 */
const GENERIC_REGISTER_MESSAGE =
  "Check your email to confirm your address. If you already have an account, sign in instead.";
const NO_PROVIDER_REGISTER_MESSAGE =
  "Your account is ready; you can sign in now. Email delivery is not set up yet, so no confirmation email was sent.";
/**
 * The body depends only on whether the platform has an email provider (identical for every
 * address, so it is no enumeration oracle) and never claims an email was sent when none can be.
 */
function genericRegisterBody() {
  const emailDelivery = hasEmailProvider();
  return {
    message: emailDelivery ? GENERIC_REGISTER_MESSAGE : NO_PROVIDER_REGISTER_MESSAGE,
    verificationRequired: emailDelivery,
    emailDelivery: emailDelivery ? ("available" as const) : ("unavailable" as const),
    next: "login",
  };
}

/**
 * 429 body for the credential throttles. `messageKey` names the client catalog entry
 * (`components.authErrors.*` / `forms.serverErrors.*`) so the sentence is shown in the user's language (B14); `message`
 * stays the English text for API clients.
 */
function retryAfterBody(message: string, code: string, retryAfterMs: number, messageKey: string) {
  return {
    message,
    code,
    messageKey,
    details: { retryAfterSeconds: Math.max(1, Math.ceil(retryAfterMs / 1000)) },
  };
}

// =============================================
// Route registration
// =============================================

export function registerAuthRoutes(app: Express): void {
  const router = Router();

  // Separate credential budgets shared by all production app instances.
  const loginLockout = buildLockoutTracker("login");
  const changePasswordLockout = buildLockoutTracker("change-password");
  const forgotPasswordBudget = buildLockoutTracker("email-links");
  const resetPasswordLockout = buildLockoutTracker("reset-password");
  const mfaLockout = buildLockoutTracker("mfa");

  /** Body of a successful sign-in (password, or password + second factor). */
  async function loginResponse(
    user: {
      id: string;
      email: string;
      name: string;
      isAdmin: unknown;
      userType: string | null;
      emailVerified: boolean;
      createdAt: Date;
    },
    token: string,
    refreshToken: string
  ) {
    const mfaRequiredBy = (await isMfaEnabled(user.id)) ? [] : await companiesRequiringMfa(user.id);
    return {
      token,
      refreshToken,
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        isAdmin: user.isAdmin === true,
        userType: user.userType || "customer",
      },
      mfaEnrollmentRequired: mfaRequiredBy.length > 0,
      mfaRequiredByCompanies: mfaRequiredBy,
      emailVerification: emailVerificationState(user),
    };
  }

  /** Re-issue this session's access token with a fresh MFA time (step-up / enrolment). */
  function refreshAccessWithMfa(req: Request, res: Response, user: TokenUser): string {
    const token = generateToken(user, req.authSessionId ?? undefined, { mfaAt: Date.now() });
    res.cookie(accessCookieName(), token, {
      ...authCookieBaseOptions(),
      maxAge: ACCESS_TOKEN_TTL_SECONDS * 1000,
    });
    clearAuthenticationCache(req);
    return token;
  }

  // Dummy bcrypt hash generated once at startup. Used when the email is
  // unknown so we still spend CPU on a comparison — this removes the
  // timing signal that distinguishes "no such user" from "wrong password".
  const DUMMY_HASH = bcrypt.hashSync("account_enumeration_placeholder", 10);

  async function onLockout(
    req: Request,
    email: string,
    user: { id: string; email: string } | undefined,
    status: LockoutStatus,
    surface: LockoutSurface
  ): Promise<void> {
    const retryAfterSeconds = Math.ceil(status.retryAfterMs / 1000);
    await auditSecurityEvent(req, "auth.lockout", user?.id ?? null, {
      email,
      failures: status.failures,
      retryAfterSeconds,
      surface,
    });
    if (!user) return;
    const minutes = Math.ceil(retryAfterSeconds / 60);
    const copyKey =
      surface === "login"
        ? "signInLocked"
        : surface === "mfa"
          ? "mfaCodesLocked"
          : "passwordCheckLocked";
    try {
      await storage.createNotification({
        userId: user.id,
        companyId: null,
        type: "system",
        ...notificationCopy(`notification.${copyKey}.title`, `notification.${copyKey}.message`, {
          minutes,
        }),
        priority: "high",
        actionUrl: "/settings/security",
      } as Parameters<typeof storage.createNotification>[0]);
    } catch (err) {
      log.warn({ err, userId: user.id }, "Failed to create lockout notification");
    }
    if (hasEmailProvider()) {
      void sendLockoutEmail(user, surface, minutes).catch(() => undefined);
    }
  }

  // =====================================
  // Auth Routes
  // =====================================

  // Customer self-signup (SaaS customers only - clients must use invitation)
  router.post(
    "/auth/register",
    strictBody(registerBodySchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { captchaToken, plan, billingCycle, planSource, referralCode, ...body } =
        req.body as RegisterBody;
      const captcha = await verifyCaptcha(captchaToken, clientIp(req));
      if (!captcha.ok) return captchaFailure(res, captcha.reason);
      // Checked before the account lookup so the answer never depends on the email.
      if (await refuseBreachedPassword(res, body.password)) return;
      const existingUser = await storage.getUserByEmail(body.email);
      const claimable =
        !!existingUser &&
        isPlaceholderPasswordHash(existingUser.passwordHash) &&
        (await storage.getCompaniesByUserId(existingUser.id)).length === 0;

      // Hash first in every branch so timing does not reveal the outcome.
      const passwordHash = await bcrypt.hash(body.password, 10);

      if (existingUser && !claimable) {
        await auditSecurityEvent(req, "auth.register_existing", existingUser.id, {
          email: body.email,
        });
        if (hasEmailProvider()) {
          void sendEmail(
            existingUser.email,
            "Someone tried to create an account with your email",
            "Someone tried to register a new Ticked account with this email address. You already have an account: sign in, or use 'Forgot password' if you cannot.",
            { category: "security", sensitive: true }
          ).catch(() => undefined);
        }
        return res.json(genericRegisterBody());
      }

      // SECURITY: Force userType to 'customer' - never trust client-supplied userType.
      let user;
      try {
        if (claimable && existingUser) {
          user = await storage.claimUncredentialedUser(existingUser, body.name, passwordHash);
          if (!user) return res.json(genericRegisterBody());
        } else {
          user = await storage.createUser({
            name: body.name,
            email: body.email,
            phone: body.phone,
            userType: "customer", // FORCED: Self-signup users are always customers
            isAdmin: false, // FORCED: Self-signup users cannot be admins
            passwordHash,
          } as Parameters<typeof storage.createUser>[0]);
        }
      } catch (err) {
        if (isUniqueViolation(err)) {
          return res.json(genericRegisterBody());
        }
        throw err;
      }

      // R01-07: honour the supplied company name.
      const companyName = body.companyName?.trim() || `${body.name}'s Company`;
      const company = await provisionCustomerCompany(user.id, companyName, {
        trnVatNumber: body.trn,
        locale: body.locale,
      });

      // STEP4: freeze the trial end the sign-up screen showed, and record the chosen plan.
      await freezeTrialEnd(company.id);
      if (plan) {
        await recordPlanChoice(
          company.id,
          {
            planId: plan,
            billingCycle: billingCycle ?? "monthly",
            source: planSource ?? "signup_picked",
          },
          { userId: user.id, req }
        );
      }

      await recordSignupReferral(referralCode, { id: user.id, email: user.email });

      const mail = await sendVerificationEmail({ id: user.id, email: user.email, name: user.name });
      await auditSecurityEvent(req, "auth.register", user.id, {
        companyId: company.id,
        verificationEmail: mail.status,
        chosenPlanId: plan ?? null,
        chosenBillingCycle: plan ? (billingCycle ?? "monthly") : null,
        planSource: plan ? (planSource ?? "signup_picked") : null,
      });

      // No session: identical to the existing-account answer (R17-14).
      res.json(genericRegisterBody());
    })
  );

  // Login with per email+IP progressive lockout (R01-12): 5 failures in 15
  // minutes, then 10 in an hour. Attempts made while locked are refused with
  // 429 and are not counted, so retrying never extends the lockout.
  router.post(
    "/auth/login",
    // Sign-in is JSON only: form-encoded requests are refused.
    (req: Request, res: Response, next: NextFunction) => {
      if (req.is("application/json")) return next();
      return res.status(415).json({
        message: "Sign in requests must be sent as JSON.",
        code: "JSON_REQUIRED",
      });
    },
    strictBody(loginBodySchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { email, password } = req.body as z.output<typeof loginBodySchema>;
      const key = credentialKey(req, email);
      const lock = await loginLockout.status(key);
      if (lock.locked) {
        res.setHeader("Retry-After", String(Math.ceil(lock.retryAfterMs / 1000)));
        return res
          .status(429)
          .json(
            retryAfterBody(
              "Too many failed sign-in attempts for this email. Please wait before trying again.",
              "ACCOUNT_LOCKED",
              lock.retryAfterMs,
              "components.authErrors.loginLocked"
            )
          );
      }

      const user = await storage.getUserByEmail(email);
      const usable = user && !isPlaceholderPasswordHash(user.passwordHash);
      // Always compare against *some* hash so the timing is constant.
      const isValid = usable
        ? await bcrypt.compare(password, user.passwordHash)
        : (await bcrypt.compare(password, DUMMY_HASH), false);

      if (!user || !isValid) {
        const after = await loginLockout.recordFailure(key);
        if (user) {
          await auditSecurityEvent(req, "auth.login_failure", user.id, {
            reason: "invalid_password",
            failures: after.failures,
          });
        }
        if (after.lockedNow) await onLockout(req, email.trim().toLowerCase(), user, after, "login");
        return res
          .status(401)
          .json({ message: "Invalid credentials", code: "INVALID_CREDENTIALS" });
      }
      await loginLockout.reset(key);

      // W5-E: MFA accounts get a short-lived pending token, never a session, until the
      // second factor is verified at /auth/mfa/verify-login.
      if (await isMfaEnabled(user.id)) {
        return res.json({
          mfaRequired: true,
          mfaToken: generateMfaPendingToken(user),
          methods: ["totp", "recovery_code"],
        });
      }

      const { token, refreshToken } = await issueAuthTokens(req, res, user);
      await recordLoginSuccess(req, user, { method: "password" });
      res.json(await loginResponse(user, token, refreshToken));
    })
  );

  // W5-E: second step of an MFA sign-in. Failed codes count toward a per-user lockout.
  router.post(
    "/auth/mfa/verify-login",
    strictBody(mfaVerifyLoginSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { code, mfaToken: bodyToken } = req.body as z.output<typeof mfaVerifyLoginSchema>;
      const mfaToken = bodyToken ?? readCookie(req, mfaPendingCookie()) ?? "";
      const pending = mfaToken ? verifyMfaPendingToken(mfaToken) : null;
      if (!pending || (await isTokenBlacklisted(mfaToken))) {
        return res.status(401).json({
          message: "Your sign-in expired. Enter your password again.",
          code: "MFA_TOKEN_INVALID",
        });
      }
      const key = `mfa|${pending.userId}`;
      const lock = await mfaLockout.status(key);
      if (lock.locked) {
        res.setHeader("Retry-After", String(Math.ceil(lock.retryAfterMs / 1000)));
        return res
          .status(429)
          .json(
            retryAfterBody(
              "Too many invalid codes. Please wait before trying again.",
              "ACCOUNT_LOCKED",
              lock.retryAfterMs,
              "components.authErrors.codesLocked"
            )
          );
      }
      const user = await storage.getUser(pending.userId);
      if (!user || (pending.tv ?? 0) !== (user.tokenVersion ?? 0)) {
        return res.status(401).json({
          message: "Your sign-in expired. Enter your password again.",
          code: "MFA_TOKEN_INVALID",
        });
      }
      const verdict = await verifySecondFactor(user.id, code);
      if (!verdict.ok) {
        const after = await mfaLockout.recordFailure(key);
        await auditSecurityEvent(req, "auth.mfa_challenge_failed", user.id, {
          reason: verdict.code,
          failures: after.failures,
        });
        if (after.lockedNow) await onLockout(req, user.email, user, after, "mfa");
        return res.status(401).json({
          message: "That code is not valid. Try the current code from your authenticator app.",
          code: verdict.code === "MFA_CODE_REUSED" ? "MFA_CODE_REUSED" : "MFA_CODE_INVALID",
        });
      }
      // T-740: the pending token is single-use. The blacklist insert (token_hash is the PK) is the
      // gate: only the request that inserts it may issue tokens, so two concurrent verifications
      // with the same pending token cannot both succeed.
      if (!(await blacklistToken(mfaToken))) {
        // T-787: the losing request already consumed a recovery code in verifySecondFactor, so
        // record that before refusing (the winner records its own use below).
        if (verdict.method === "recovery_code") {
          await auditSecurityEvent(req, "mfa.recovery_code_used", user.id, {
            remaining: verdict.recoveryCodesRemaining,
            outcome: "pending_token_already_used",
          });
        }
        return res.status(401).json({
          message: "Your sign-in expired. Enter your password again.",
          code: "MFA_TOKEN_INVALID",
        });
      }
      await mfaLockout.reset(key);
      res.clearCookie(mfaPendingCookie(), authCookieBaseOptions());
      if (verdict.method === "recovery_code") {
        await auditSecurityEvent(req, "mfa.recovery_code_used", user.id, {
          remaining: verdict.recoveryCodesRemaining,
        });
      }
      const { token, refreshToken } = await issueAuthTokens(req, res, user, {
        mfaAt: Date.now(),
      });
      await recordLoginSuccess(req, user, { method: `password+${verdict.method}` });
      res.json({
        ...(await loginResponse(user, token, refreshToken)),
        ...(verdict.method === "recovery_code"
          ? { recoveryCodesRemaining: verdict.recoveryCodesRemaining }
          : {}),
      });
    })
  );

  router.get(
    "/auth/oauth/providers",
    asyncHandler(async (_req: Request, res: Response) => {
      res.json({ providers: getOAuthProviderInfo() });
    })
  );

  // R01-15: SSO configuration status for the login page. SAML is not
  // implemented; it is reported as requiring external IdP metadata.
  router.get(
    "/auth/sso/status",
    asyncHandler(async (_req: Request, res: Response) => {
      res.json(ssoStatus());
    })
  );

  router.get(
    "/auth/oauth/:provider/start",
    asyncHandler(async (req: Request, res: Response) => {
      res.set("Cache-Control", "no-store");
      const provider = req.params.provider;
      if (!isOAuthProviderId(provider)) {
        return res
          .status(404)
          .json({ message: "Unknown OAuth provider", code: "UNKNOWN_OAUTH_PROVIDER" });
      }

      try {
        const redirectTo = await createOAuthAuthorizationUrl(
          provider,
          req,
          withOAuthSignupReferral(
            withOAuthSignupLocale(req.query.next, req.query.locale),
            req.query.ref
          )
        );
        // The state is bound to the browser that started the flow, for every provider, so a
        // callback link made elsewhere cannot sign a different browser in.
        const startedState = redirectTo.searchParams.get("state");
        if (!startedState) throw new OAuthIdentityError("Authorization state is missing");
        if (provider === "microsoft") {
          res.clearCookie(microsoftCookie("mailbox"), authCookieBaseOptions());
        }
        res.cookie(oauthStateCookie(provider), oauthBrowserProof(provider, startedState), {
          ...authCookieBaseOptions(),
          sameSite: "lax",
          maxAge: OAUTH_STATE_TTL_MS,
        });
        log.info({ provider, ip: req.ip }, "OAuth login started");
        return res.redirect(redirectTo.toString());
      } catch (err) {
        log.warn({ err, provider, ip: req.ip }, "OAuth login start failed");
        return res.redirect(oauthCallbackFailureUrl(req.query.next));
      }
    })
  );

  router.get(
    "/auth/oauth/:provider/callback",
    asyncHandler(async (req: Request, res: Response) => {
      res.set("Cache-Control", "no-store");
      res.set("Referrer-Policy", "no-referrer");
      const provider = req.params.provider;
      if (!isOAuthProviderId(provider)) {
        return res.redirect(oauthCallbackFailureUrl());
      }

      let nextPath: string | undefined;
      try {
        {
          const browserState = readCookie(req, oauthStateCookie(provider));
          const state = req.query.state;
          if (
            typeof state !== "string" ||
            !state ||
            browserState !== oauthBrowserProof(provider, state)
          ) {
            throw new OAuthIdentityError("Authorization did not start in this browser");
          }
          res.clearCookie(oauthStateCookie(provider), {
            ...authCookieBaseOptions(),
            sameSite: "lax",
          });
        }
        const state = await consumeOAuthState(provider, req.query.state);
        nextPath = state.nextPath;
        const profile = await exchangeOAuthCallback(
          provider,
          callbackUrlFromRequest(req, provider),
          state
        );
        if (provider === "microsoft" && !profile.emailVerified) {
          const secret = await startMicrosoftMailboxChallenge(profile, state.nextPath);
          clearAuthCookies(res);
          res.cookie(microsoftCookie("mailbox"), secret, {
            ...authCookieBaseOptions(),
            maxAge: OAUTH_MAILBOX_TTL_MS,
          });
          return res.redirect(`${frontendBaseUrl()}/login?microsoft_mailbox=1`);
        }
        return res.redirect(await completeOAuthSignIn(req, res, profile, state.nextPath));
      } catch (err) {
        log.warn({ code: errorCode(err), provider, ip: req.ip }, "OAuth login callback failed");
        clearAuthCookies(res);
        // Never put the carried referral code or signup language in the browser URL.
        const visibleNext = nextPath
          ? extractOAuthSignupReferral(extractOAuthSignupLocale(nextPath).nextPath).nextPath
          : undefined;
        return res.redirect(oauthCallbackFailureUrl(visibleNext));
      }
    })
  );

  router.post(
    "/auth/oauth/microsoft/verify-mailbox",
    strictBody(microsoftMailboxSchema),
    asyncHandler(async (req: Request, res: Response) => {
      res.set("Cache-Control", "no-store");
      const { code } = parsedBody<z.output<typeof microsoftMailboxSchema>>(req);
      const pending = await consumeMicrosoftMailboxChallenge(
        readCookie(req, microsoftCookie("mailbox")),
        code
      );
      if (!pending) {
        return res.status(400).json({
          code: "OAUTH_MAILBOX_CODE_INVALID",
          message: "The Microsoft verification code is invalid or expired.",
        });
      }
      res.clearCookie(microsoftCookie("mailbox"), authCookieBaseOptions());
      try {
        const redirectTo = await completeOAuthSignIn(
          req,
          res,
          pending.profile,
          pending.nextPath,
          pending.expectedUserId
        );
        return res.json({ redirectTo });
      } catch (err) {
        // Log neither the submitted code nor browser secret.
        log.warn(
          { code: errorCode(err) },
          "Microsoft sign-in could not complete after mailbox verification"
        );
        clearAuthCookies(res);
        return res.status(403).json({
          code: "OAUTH_MAILBOX_ACCOUNT_CHANGED",
          message: "Microsoft sign-in could not be completed. Start again from the sign-in page.",
        });
      }
    })
  );

  // T-787: one auth.token_reuse_detected row per legacy token. Blacklist rows carry no reason, so a
  // marker row keyed on the token (insert wins once, expiry = the token's own) de-duplicates.
  const markReuseAudited = (refreshToken: string) =>
    blacklistToken(`reuse-audited:${refreshToken}`, refreshToken);

  // Refresh token endpoint. Rotates within the same device session; reusing
  // a superseded refresh token revokes the whole session (theft detection).
  const handleRefreshToken = asyncHandler(async (req: Request, res: Response) => {
    const bodyToken = (req.body as { refreshToken?: unknown } | undefined)?.refreshToken;
    const refreshToken =
      (typeof bodyToken === "string" && bodyToken) || getRefreshTokenFromRequest(req);

    if (!refreshToken) {
      return res
        .status(400)
        .json({ message: "Refresh token is required", code: "REFRESH_TOKEN_REQUIRED" });
    }

    const payload = verifyRefreshToken(refreshToken);
    if (!payload) {
      return res
        .status(401)
        .json({ message: "Invalid or expired refresh token", code: "REFRESH_TOKEN_INVALID" });
    }

    if (await isTokenBlacklisted(refreshToken)) {
      if (!payload.sid) {
        // T-787: a legacy token blacklisted by a normal logout is replayed by stale tabs and
        // retry loops, which is not theft. blacklist rows carry no reason, so audit once per
        // token: a marker row keyed on the token (insert wins once) de-duplicates replays.
        if (await markReuseAudited(refreshToken)) {
          await auditSecurityEvent(req, "auth.token_reuse_detected", payload.userId, {
            legacy: true,
          });
        }
      }
      if (payload.sid) {
        const revoked = await revokeRefreshSession(payload.sid, { reuse: true });
        if (revoked) {
          await auditSecurityEvent(req, "auth.token_reuse_detected", payload.userId, {
            sessionId: payload.sid,
          });
        }
      }
      return res
        .status(401)
        .json({ message: "Refresh token has been revoked", code: "TOKEN_REVOKED" });
    }

    // Verify user still exists in DB
    const user = await storage.getUser(payload.userId);
    if (!user) {
      return res.status(401).json({ message: "User not found", code: "USER_NOT_FOUND" });
    }
    if ((payload.tv ?? 0) !== (user.tokenVersion ?? 0)) {
      return res
        .status(401)
        .json({ message: "Refresh token has been revoked", code: "TOKEN_REVOKED" });
    }

    const meta = sessionMeta(req);
    // W5-E: the session keeps its sign-in MFA time across rotations.
    const mfaClaims = { mfaAt: typeof payload.mfa === "number" ? payload.mfa : null };
    let sessionId = payload.sid;
    if (sessionId) {
      const session = await getRefreshSession(sessionId);
      const presented = hashToken(refreshToken);
      if (!session || session.userId !== user.id || session.revokedAt) {
        return res
          .status(401)
          .json({ message: "Session has been revoked", code: "SESSION_REVOKED" });
      }
      if (session.tokenHash !== presented) {
        if (session.replacedByTokenHash === presented) {
          await revokeRefreshSession(sessionId, { reuse: true });
          await auditSecurityEvent(req, "auth.token_reuse_detected", user.id, { sessionId });
          log.warn({ userId: user.id, sessionId }, "Refresh token reuse detected; session revoked");
        }
        return res
          .status(401)
          .json({ message: "Refresh token has been revoked", code: "TOKEN_REVOKED" });
      }
    }

    // Rotation: the consumed token can never be replayed.
    const consumed = await blacklistToken(refreshToken);
    if (!sessionId) {
      // T-733: legacy tokens have no session row to compare-and-set, so the blacklist insert is the
      // single-winner gate. A twin request that lost the insert gets no session and no token pair.
      if (!consumed) {
        if (await markReuseAudited(refreshToken)) {
          await auditSecurityEvent(req, "auth.token_reuse_detected", user.id, { legacy: true });
        }
        log.warn({ userId: user.id }, "Legacy refresh token replay detected");
        return res
          .status(401)
          .json({ message: "Refresh token has been revoked", code: "TOKEN_REVOKED" });
      }
      // Legacy refresh token (issued before sessions): start a session now.
      sessionId = randomUUID();
      const newRefresh = generateRefreshToken(user, sessionId, mfaClaims);
      await createRefreshSession(
        user.id,
        newRefresh,
        new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
        meta,
        sessionId
      );
      const newToken = generateToken(user, sessionId, mfaClaims);
      setAuthCookies(res, newToken, newRefresh);
      return res.json({ token: newToken, refreshToken: newRefresh });
    }
    const newRefreshToken = generateRefreshToken(user, sessionId, mfaClaims);
    const rotated = await rotateRefreshSession(
      sessionId,
      refreshToken,
      newRefreshToken,
      new Date(Date.now() + REFRESH_TOKEN_TTL_MS),
      meta
    );
    if (!rotated) {
      // T-647: a concurrent refresh of the same token already rotated it. Treat as replay.
      const revoked = await revokeRefreshSession(sessionId, { reuse: true });
      if (!revoked) {
        // Already revoked by a twin request: no second reuse audit.
        return res
          .status(401)
          .json({ message: "Session has been revoked", code: "SESSION_REVOKED" });
      }
      await auditSecurityEvent(req, "auth.token_reuse_detected", user.id, { sessionId });
      log.warn(
        { userId: user.id, sessionId },
        "Concurrent refresh replay detected; session revoked"
      );
      return res
        .status(401)
        .json({ message: "Refresh token has been revoked", code: "TOKEN_REVOKED" });
    }
    const newToken = generateToken(user, sessionId, mfaClaims);
    setAuthCookies(res, newToken, newRefreshToken);

    res.json({
      token: newToken,
      refreshToken: newRefreshToken,
    });
  });

  router.post("/auth/refresh-token", handleRefreshToken);
  router.post("/auth/refresh", handleRefreshToken);

  // =====================================
  // PASSWORD RESET
  // =====================================

  const hashResetToken = (token: string): string =>
    createHash("sha256").update(token).digest("hex");

  // Request a password reset link. Always returns 200 so callers cannot
  // discover whether a specific email is registered. Every request counts
  // against an email+IP budget (5 per 15 minutes).
  router.post(
    "/auth/forgot-password",
    strictBody(forgotPasswordSchema.extend({ captchaToken: z.string().max(4096).optional() })),
    asyncHandler(async (req: Request, res: Response) => {
      const { email, captchaToken } = req.body as { email: string; captchaToken?: string };
      const captcha = await verifyCaptcha(captchaToken, clientIp(req));
      if (!captcha.ok) return captchaFailure(res, captcha.reason);
      const key = credentialKey(req, email);
      const budget = await forgotPasswordBudget.recordFailure(key);
      if (budget.locked && !budget.lockedNow) {
        res.setHeader("Retry-After", String(Math.ceil(budget.retryAfterMs / 1000)));
        return res
          .status(429)
          .json(
            retryAfterBody(
              "Too many reset requests for this email. Please wait before trying again.",
              "RATE_LIMITED",
              budget.retryAfterMs,
              "components.authErrors.resetRequestsLimited"
            )
          );
      }

      const user = await storage.getUserByEmail(email);
      // Platform-level (not per-account), so it is no enumeration oracle: with no email
      // provider no reset email can reach anyone, and we say so neutrally.
      const emailDelivery = hasEmailProvider();
      const genericResponse = {
        message: emailDelivery
          ? "If that email is registered, a reset link has been sent."
          : `If an account exists, we'll email a reset link once email delivery is set up. Contact ${supportEmail} for help.`,
        emailDelivery: emailDelivery ? ("available" as const) : ("unavailable" as const),
      };

      if (!user) {
        return res.json(genericResponse);
      }

      const rawToken = randomBytes(32).toString("hex");
      const tokenHash = hashResetToken(rawToken);
      const expiresAt = new Date(Date.now() + 60 * 60 * 1000);

      const issued = await storage.replacePasswordResetToken({
        userId: user.id,
        email: user.email,
        tokenHash,
        expiresAt,
      });
      if (!issued) return res.json(genericResponse);
      await auditSecurityEvent(req, "auth.password_reset_requested", user.id, {});

      const env = getEnv();
      // Canonical public URL: FRONTEND_URL first, AUTH_PUBLIC_URL as fallback
      // (same precedence as OAuth redirects in oauth.service.ts).
      const appUrl = (env.FRONTEND_URL || env.AUTH_PUBLIC_URL || "").replace(/\/+$/, "");
      const resetUrl = `${appUrl}/reset-password?token=${rawToken}`;

      log.info({ userId: user.id }, "Password reset requested");

      if (isDevCredentialExposureAllowed()) {
        return res.json({ ...genericResponse, devResetUrl: resetUrl });
      }

      if (!appUrl) {
        log.error("FRONTEND_URL/AUTH_PUBLIC_URL not set; cannot build password reset link");
      } else if (!hasEmailProvider()) {
        log.error(
          "No email provider configured (RESEND_API_KEY or SMTP_*); password reset email not sent"
        );
      } else {
        // Failures stay server-side: the response is identical either way so
        // callers can't probe which emails exist or whether delivery worked.
        try {
          await sendPasswordResetEmail(user.email, resetUrl);
        } catch (err) {
          log.error({ err, userId: user.id }, "Failed to send password reset email");
        }
      }

      return res.json(genericResponse);
    })
  );

  router.post(
    "/auth/reset-password",
    validate({ body: resetPasswordSchema }),
    asyncHandler(async (req: Request, res: Response) => {
      const { token, password } = req.body as { token: string; password: string };
      const key = `reset|${clientIp(req)}`;
      const lock = await resetPasswordLockout.status(key);
      if (lock.locked) {
        res.setHeader("Retry-After", String(Math.ceil(lock.retryAfterMs / 1000)));
        return res
          .status(429)
          .json(
            retryAfterBody(
              "Too many invalid reset attempts. Please wait before trying again.",
              "RATE_LIMITED",
              lock.retryAfterMs,
              "components.authErrors.resetAttemptsLocked"
            )
          );
      }
      passwordPolicySchema.parse(password);
      if (await refuseBreachedPassword(res, password)) return;

      const tokenHash = hashResetToken(token);
      const record = await storage.findValidPasswordResetToken(tokenHash);
      const reset =
        record &&
        (await storage.resetPasswordWithToken(
          record.userId,
          tokenHash,
          await bcrypt.hash(password, 10)
        ));

      if (!record || !reset) {
        await resetPasswordLockout.recordFailure(key);
        return res.status(400).json({
          message: "This reset link is invalid or has expired. Please request a new one.",
          code: "RESET_TOKEN_INVALID",
        });
      }

      // R01-06: every device signed in before the reset is signed out.
      await revokeAllUserTokens(record.userId);
      await auditSecurityEvent(req, "auth.password_reset", record.userId, {});
      if (reset.scrub) {
        // T-1068: a never-verified account was cleaned up as part of the reset.
        await auditSecurityEvent(req, "auth.reset_unverified_account", record.userId, {
          ...scrubSummary(reset.scrub),
        });
        await afterUnverifiedScrub(record.userId, reset.scrub, "password_reset_unverified");
      }

      log.info({ userId: record.userId }, "Password reset completed");

      res.json({
        message:
          "Your password has been reset and every other session was signed out. You can now sign in with your new password.",
      });
    })
  );

  // R01-13: change password while signed in. Revokes every other session and
  // token, then starts a fresh session for this device.
  router.post(
    "/auth/change-password",
    authMiddleware,
    strictBody(changePasswordBodySchema),
    asyncHandler(async (req: Request, res: Response) => {
      const userId = req.user!.id;
      const { currentPassword, newPassword } = req.body as z.output<
        typeof changePasswordBodySchema
      >;
      const key = `cp|${userId}`;
      const lock = await changePasswordLockout.status(key);
      if (lock.locked) {
        res.setHeader("Retry-After", String(Math.ceil(lock.retryAfterMs / 1000)));
        return res
          .status(429)
          .json(
            retryAfterBody(
              "Too many failed attempts. Please wait before trying again.",
              "ACCOUNT_LOCKED",
              lock.retryAfterMs,
              "components.authErrors.failedAttemptsLocked"
            )
          );
      }
      const user = await storage.getUser(userId);
      if (!user) return res.status(401).json({ message: "User not found", code: "USER_NOT_FOUND" });
      const ok =
        !isPlaceholderPasswordHash(user.passwordHash) &&
        (await bcrypt.compare(currentPassword, user.passwordHash));
      if (!ok) {
        const after = await changePasswordLockout.recordFailure(key);
        await auditSecurityEvent(req, "auth.password_change_failed", user.id, {
          reason: "CURRENT_PASSWORD_INVALID",
          failures: after.failures,
        });
        if (after.lockedNow) await onLockout(req, user.email, user, after, "change-password");
        return res
          .status(400)
          .json({ message: "Current password is incorrect", code: "CURRENT_PASSWORD_INVALID" });
      }
      if (await bcrypt.compare(newPassword, user.passwordHash)) {
        return res.status(400).json({
          message: "Choose a password different from the current one",
          code: "PASSWORD_UNCHANGED",
        });
      }
      await changePasswordLockout.reset(key);
      if (await refuseBreachedPassword(res, newPassword)) return;

      // T-572: one conditional statement bumps the token version and revokes sessions, and only
      // while the hash we verified is still stored (an OAuth link may have wiped it meanwhile).
      const newVersion = await changePasswordIfHashUnchanged(
        userId,
        user.passwordHash,
        await bcrypt.hash(newPassword, 10)
      );
      if (newVersion === null) {
        return res.status(409).json({
          message: "Your account changed while the password was updated. Sign in again.",
          code: "ACCOUNT_CHANGED",
        });
      }
      await auditSecurityEvent(req, "auth.password_change", userId, {});
      clearAuthenticationCache(req);

      const { token, refreshToken } = await issueAuthTokens(req, res, {
        ...user,
        tokenVersion: newVersion,
      });
      res.json({
        message: "Password changed. Every other session was signed out.",
        token,
        refreshToken,
      });
    })
  );

  // R01-13: list and revoke device sessions.
  router.get(
    "/auth/sessions",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const sessions = await listActiveSessions(req.user!.id);
      res.json({
        sessions: sessions.map((s) => ({ ...s, current: s.id === req.authSessionId })),
      });
    })
  );

  router.delete(
    "/auth/sessions/:sessionId",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = zUuid.safeParse(req.params.sessionId);
      if (!parsed.success) {
        return res.status(404).json({ message: "Session not found", code: "NOT_FOUND" });
      }
      const revoked = await revokeRefreshSession(parsed.data, { userId: req.user!.id });
      if (!revoked) {
        return res.status(404).json({ message: "Session not found", code: "NOT_FOUND" });
      }
      await auditSecurityEvent(req, "auth.session_revoked", req.user!.id, {
        sessionId: parsed.data,
      });
      if (parsed.data === req.authSessionId) clearAuthCookies(res);
      res.json({ ok: true, current: parsed.data === req.authSessionId });
    })
  );

  router.post(
    "/auth/logout-all",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      await revokeAllUserTokens(req.user!.id);
      await auditSecurityEvent(req, "auth.logout_all", req.user!.id, {});
      clearAuthCookies(res);
      res.json({ ok: true });
    })
  );

  router.get(
    "/auth/me",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const userId = req.user!.id;
      const user = await storage.getUser(userId);
      if (!user) {
        return res.status(404).json({ message: "User not found", code: "USER_NOT_FOUND" });
      }
      // STEP5: how many customer portals this login can open (drives "Supplier portals").
      const portalAccounts = (await portalAccountsForUser(user.id)).length;
      // T-320: features this deployment excludes (DISABLED_FEATURES); the client hides them.
      res.json({
        ...publicUser(user),
        portalAccounts,
        disabledFeatures: [...disabledFeatureIds()],
      });
    })
  );

  // =====================================
  // W5-E: MFA, email verification, security overview
  // =====================================

  // Public: which abuse controls are switched on (for the register/forgot pages).
  router.get(
    "/auth/security/config",
    asyncHandler(async (_req: Request, res: Response) => {
      res.json({
        captcha: captchaStatus(),
        breachedPassword: breachedPasswordStatus(),
        mfa: { available: true, methods: ["totp", "recovery_code"] },
      });
    })
  );

  router.get(
    "/auth/security/overview",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const user = await storage.getUser(req.user!.id);
      if (!user) return res.status(401).json({ message: "User not found", code: "USER_NOT_FOUND" });
      const mfa = await mfaStatus(user.id);
      res.json({
        mfa,
        mfaRequiredByCompanies: mfa.enabled ? [] : await companiesRequiringMfa(user.id),
        emailVerification: emailVerificationState(user),
        currentSessionMfaAt: req.authMfaAt ?? null,
      });
    })
  );

  router.get(
    "/auth/mfa/status",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      res.json(await mfaStatus(req.user!.id));
    })
  );

  // Start enrolment: a pending secret + QR code. Nothing changes until confirmed.
  router.post(
    "/auth/mfa/enroll",
    authMiddleware,
    strictBody(z.object({})),
    asyncHandler(async (req: Request, res: Response) => {
      // T-1068: no second factor on an account whose mailbox is unproven (a no-op while email
      // verification gating is off).
      const account = await storage.getUser(req.user!.id);
      if (!account)
        return res.status(401).json({ message: "User not found", code: "USER_NOT_FOUND" });
      const unverified = emailVerifiedNowBody(account);
      if (unverified) return res.status(403).json(unverified);
      if (await isMfaEnabled(req.user!.id)) {
        return res.status(409).json({
          message: "Two-factor authentication is already on",
          code: "MFA_ALREADY_ENABLED",
        });
      }
      const start = await beginEnrollment(req.user!.id, req.user!.email);
      res.json(start);
    })
  );

  // Confirm enrolment with a code; returns the ten recovery codes exactly once.
  router.post(
    "/auth/mfa/enroll/confirm",
    authMiddleware,
    strictBody(mfaCodeBodySchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { code } = req.body as z.output<typeof mfaCodeBodySchema>;
      const account = await storage.getUser(req.user!.id);
      if (!account)
        return res.status(401).json({ message: "User not found", code: "USER_NOT_FOUND" });
      const unverified = emailVerifiedNowBody(account);
      if (unverified) return res.status(403).json(unverified);
      const result = await confirmEnrollment(req.user!.id, code);
      if (!result.ok) {
        const status = result.code === "MFA_ALREADY_ENABLED" ? 409 : 400;
        return res
          .status(status)
          .json({ message: "Could not turn on two-factor authentication", code: result.code });
      }
      await auditSecurityEvent(req, "mfa.enrolled", req.user!.id, {});
      const user = await storage.getUser(req.user!.id);
      if (!user) return res.status(401).json({ message: "User not found", code: "USER_NOT_FOUND" });
      const token = refreshAccessWithMfa(req, res, user);
      res.json({ enabled: true, recoveryCodes: result.recoveryCodes, token });
    })
  );

  // Turning MFA off needs the password AND a current code (or a recovery code).
  router.post(
    "/auth/mfa/disable",
    authMiddleware,
    strictBody(mfaDisableSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { password, code } = req.body as z.output<typeof mfaDisableSchema>;
      const key = `mfa|${req.user!.id}`;
      // Wrong passwords count on the change-password budget, which only a correct
      // password clears; a valid second factor elsewhere must not reset it.
      const pwKey = `cp|${req.user!.id}`;
      const pwLock = await changePasswordLockout.status(pwKey);
      if (pwLock.locked) {
        res.setHeader("Retry-After", String(Math.ceil(pwLock.retryAfterMs / 1000)));
        return res
          .status(429)
          .json(
            retryAfterBody(
              "Too many failed attempts. Please wait before trying again.",
              "ACCOUNT_LOCKED",
              pwLock.retryAfterMs,
              "components.authErrors.failedAttemptsLocked"
            )
          );
      }
      const lock = await mfaLockout.status(key);
      if (lock.locked) {
        res.setHeader("Retry-After", String(Math.ceil(lock.retryAfterMs / 1000)));
        return res
          .status(429)
          .json(
            retryAfterBody(
              "Too many invalid codes.",
              "ACCOUNT_LOCKED",
              lock.retryAfterMs,
              "components.authErrors.codesLocked"
            )
          );
      }
      const user = await storage.getUser(req.user!.id);
      if (!user) return res.status(401).json({ message: "User not found", code: "USER_NOT_FOUND" });
      const passwordOk =
        !isPlaceholderPasswordHash(user.passwordHash) &&
        (await bcrypt.compare(password, user.passwordHash));
      if (!passwordOk) {
        const after = await changePasswordLockout.recordFailure(pwKey);
        await auditSecurityEvent(req, "auth.mfa_challenge_failed", user.id, {
          reason: "CURRENT_PASSWORD_INVALID",
          failures: after.failures,
          disable: true,
        });
        if (after.lockedNow) await onLockout(req, user.email, user, after, "change-password");
        return res
          .status(400)
          .json({ message: "Current password is incorrect", code: "CURRENT_PASSWORD_INVALID" });
      }
      await changePasswordLockout.reset(pwKey);
      const required = await (async () => {
        // A company that requires MFA for this user's role blocks turning it off.
        const companies = await storage.getCompaniesByUserId(user.id);
        for (const c of companies) {
          const policy = await getCompanyMfaPolicy(c.id);
          const m = await storage.getUserRole(c.id, user.id);
          if (policyCoversRole(policy, m ? normalizeCompanyRole(m.role) : null)) return c.id;
        }
        return null;
      })();
      if (required) {
        return res.status(409).json({
          message: "A company you belong to requires two-factor authentication.",
          code: "MFA_REQUIRED_BY_POLICY",
          details: { companyId: required },
        });
      }
      const verdict = await verifySecondFactor(user.id, code);
      if (!verdict.ok) {
        // No MFA, no codes to guess: do not count it toward the lockout or send "wrong codes" copy.
        if (verdict.code === "MFA_NOT_ENABLED") {
          return res.status(400).json({ message: "That code is not valid", code: verdict.code });
        }
        const after = await mfaLockout.recordFailure(key);
        await auditSecurityEvent(req, "auth.mfa_challenge_failed", user.id, {
          reason: verdict.code,
          failures: after.failures,
          disable: true,
        });
        if (after.lockedNow) await onLockout(req, user.email, user, after, "mfa");
        return res.status(400).json({ message: "That code is not valid", code: verdict.code });
      }
      await mfaLockout.reset(key);
      await disableMfa(user.id);
      await auditSecurityEvent(req, "mfa.disabled", user.id, { method: verdict.method });
      res.json({ enabled: false });
    })
  );

  router.post(
    "/auth/mfa/recovery-codes",
    authMiddleware,
    strictBody(mfaCodeBodySchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { code } = req.body as z.output<typeof mfaCodeBodySchema>;
      const key = `mfa|${req.user!.id}`;
      const lock = await mfaLockout.status(key);
      if (lock.locked) {
        res.setHeader("Retry-After", String(Math.ceil(lock.retryAfterMs / 1000)));
        return res
          .status(429)
          .json(
            retryAfterBody(
              "Too many invalid codes.",
              "ACCOUNT_LOCKED",
              lock.retryAfterMs,
              "components.authErrors.codesLocked"
            )
          );
      }
      const verdict = await verifySecondFactor(req.user!.id, code);
      if (!verdict.ok) {
        // No MFA, no codes to guess: do not count it toward the lockout or send "wrong codes" copy.
        if (verdict.code === "MFA_NOT_ENABLED") {
          return res.status(400).json({ message: "That code is not valid", code: verdict.code });
        }
        const after = await mfaLockout.recordFailure(key);
        await auditSecurityEvent(req, "auth.mfa_challenge_failed", req.user!.id, {
          reason: verdict.code,
          failures: after.failures,
          recoveryCodes: true,
        });
        if (after.lockedNow) await onLockout(req, req.user!.email, req.user, after, "mfa");
        return res.status(400).json({ message: "That code is not valid", code: verdict.code });
      }
      await mfaLockout.reset(key);
      const recoveryCodes = await regenerateRecoveryCodes(req.user!.id);
      await auditSecurityEvent(req, "mfa.recovery_codes_regenerated", req.user!.id, {});
      res.json({ recoveryCodes });
    })
  );

  // Step-up: verify a code for a sensitive action; the access token is re-issued with a
  // fresh MFA time (same session) and also returned for Bearer clients.
  router.post(
    "/auth/mfa/step-up",
    authMiddleware,
    strictBody(mfaCodeBodySchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { code } = req.body as z.output<typeof mfaCodeBodySchema>;
      const key = `mfa|${req.user!.id}`;
      const lock = await mfaLockout.status(key);
      if (lock.locked) {
        res.setHeader("Retry-After", String(Math.ceil(lock.retryAfterMs / 1000)));
        return res
          .status(429)
          .json(
            retryAfterBody(
              "Too many invalid codes.",
              "ACCOUNT_LOCKED",
              lock.retryAfterMs,
              "components.authErrors.codesLocked"
            )
          );
      }
      const verdict = await verifySecondFactor(req.user!.id, code);
      if (!verdict.ok) {
        // A user without MFA has no codes to guess: no lockout budget, no "wrong codes" email,
        // and no audit row (verifySecondFactor returns before comparing anything, and a looping
        // caller would otherwise flood audit_logs).
        if (verdict.code === "MFA_NOT_ENABLED") {
          return res.status(409).json({ message: "That code is not valid", code: verdict.code });
        }
        const after = await mfaLockout.recordFailure(key);
        await auditSecurityEvent(req, "auth.mfa_challenge_failed", req.user!.id, {
          reason: verdict.code,
          failures: after.failures,
          stepUp: true,
        });
        if (after.lockedNow) await onLockout(req, req.user!.email, req.user, after, "mfa");
        return res.status(400).json({ message: "That code is not valid", code: verdict.code });
      }
      await mfaLockout.reset(key);
      const user = (await storage.getUser(req.user!.id))!;
      const token = refreshAccessWithMfa(req, res, user);
      await auditSecurityEvent(req, "mfa.step_up", user.id, { method: verdict.method });
      res.json({ token, mfaAt: Date.now() });
    })
  );

  // Email verification: public consume, signed-in resend.
  router.post(
    "/auth/verify-email",
    strictBody(verifyEmailSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { token } = req.body as z.output<typeof verifyEmailSchema>;
      // The link is redeemed only inside a session of the account it was issued for: whoever
      // holds a copy of the link has to be signed in as that account first.
      const peeked = await peekVerificationToken(token);
      if (peeked) {
        const auth = await authenticateRequest(req);
        if (!auth || "code" in auth || auth.user.id !== peeked.userId) {
          return res.status(401).json({
            message:
              "Sign in to the account this link was sent to, then open the link again to finish verifying.",
            code: "VERIFY_SIGN_IN_REQUIRED",
          });
        }
      }
      const result = await consumeVerificationToken(token);
      if (!result.ok) {
        return res.status(400).json({
          message: "This verification link is invalid or has expired. Request a new one.",
          code: result.code,
        });
      }
      await auditSecurityEvent(req, "auth.email_verified", result.userId, {});
      await activateReferralsOnVerification({ id: result.userId });
      // A1: hand back the plan and cycle chosen at sign-up so the confirmation screen shows it again.
      res.json({ verified: true, chosenPlan: await readChoiceForUser(result.userId) });
    })
  );

  router.post(
    "/auth/verify-email/resend",
    authMiddleware,
    strictBody(z.object({})),
    asyncHandler(async (req: Request, res: Response) => {
      const user = await storage.getUser(req.user!.id);
      if (!user) return res.status(401).json({ message: "User not found", code: "USER_NOT_FOUND" });
      if (user.emailVerified) return res.json({ verified: true, sent: false });
      const key = `verify|${user.id}`;
      const budget = await forgotPasswordBudget.recordFailure(key);
      if (budget.locked && !budget.lockedNow) {
        res.setHeader("Retry-After", String(Math.ceil(budget.retryAfterMs / 1000)));
        return res
          .status(429)
          .json(
            retryAfterBody(
              "Please wait before requesting another link.",
              "RATE_LIMITED",
              budget.retryAfterMs,
              "components.authErrors.linkRequestsLimited"
            )
          );
      }
      const mail = await sendVerificationEmail(user);
      await auditSecurityEvent(req, "auth.email_verification_sent", user.id, {
        status: mail.status,
      });
      res.json({ verified: false, sent: mail.status === "sent", status: mail.status });
    })
  );

  // Login history: this account's sign-in and security events (newest first).
  router.get(
    "/auth/login-history",
    authMiddleware,
    asyncHandler(async (req: Request, res: Response) => {
      const parsed = loginHistoryQuerySchema.safeParse(req.query);
      if (!parsed.success) {
        return res.status(400).json({ message: "Invalid query", code: "VALIDATION_ERROR" });
      }
      const rows = await storage.getUserSecurityEvents(req.user!.id, {
        limit: parsed.data.limit ?? 50,
      });
      res.json({
        events: rows
          .filter((r) => /^(auth|mfa)\./.test(r.action))
          .map((r) => ({
            id: r.id,
            action: r.action,
            at: r.createdAt,
            ipAddress: r.ipAddress,
            userAgent: r.userAgent,
          })),
      });
    })
  );

  // Logout endpoint — revokes the device session plus the access and refresh
  // tokens presented. Malformed tokens are a no-op (we still return 200 so
  // the client proceeds with its local cleanup).
  router.post(
    "/auth/logout",
    asyncHandler(async (req: Request, res: Response) => {
      const revokeIfValid = async (raw: string | undefined) => {
        if (!raw) return;
        const decoded = verifySignedToken(raw);
        if (!decoded?.exp) return; // invalid or already expired
        await blacklistToken(raw);
        if (decoded.sid) await revokeRefreshSession(decoded.sid, { userId: decoded.userId });
      };

      // T-721: revoke the token that authenticates (a junk cookie beside a valid Bearer must not
      // leave the Bearer live).
      await authenticateRequest(req);
      const accessToken = getAuthenticatedToken(req) ?? undefined;
      const bodyToken = (req.body as { refreshToken?: unknown } | undefined)?.refreshToken;
      const refreshToken: string | undefined =
        (typeof bodyToken === "string" && bodyToken) ||
        getRefreshTokenFromRequest(req) ||
        undefined;

      await revokeIfValid(accessToken);
      await revokeIfValid(refreshToken);
      clearAuthCookies(res);

      res.json({ ok: true });
    })
  );

  // =====================================
  // PUBLIC - INVITATION ACCEPTANCE (admin-created client invitations)
  // =====================================

  // Verify invitation token (public endpoint)
  router.get(
    "/invitations/verify/:token",
    asyncHandler(async (req: Request, res: Response) => {
      const { token } = req.params;
      const invitation = await storage.getInvitationByToken(token);

      if (!invitation) {
        return res
          .status(404)
          .json({ message: "Invitation not found", code: "INVITATION_NOT_FOUND" });
      }

      if (invitation.status !== "pending") {
        return res.status(400).json({
          message: `Invitation has been ${invitation.status}`,
          code: "INVITATION_NOT_PENDING",
        });
      }

      if (new Date() > invitation.expiresAt) {
        return res
          .status(400)
          .json({ message: "Invitation has expired", code: "INVITATION_EXPIRED" });
      }

      // Get company details if associated
      let company = null;
      if (invitation.companyId) {
        company = await storage.getCompany(invitation.companyId);
      }

      res.json({
        email: invitation.email,
        role: invitation.role,
        userType: invitation.userType,
        company: company ? { id: company.id, name: company.name } : null,
      });
    })
  );

  // Accept invitation and create account (public endpoint)
  router.post(
    "/invitations/accept/:token",
    strictBody(acceptAdminInvitationSchema),
    asyncHandler(async (req: Request, res: Response) => {
      const { token } = req.params;
      const { name, password } = req.body as z.output<typeof acceptAdminInvitationSchema>;

      const invitation = await storage.getInvitationByToken(token);

      if (!invitation) {
        return res
          .status(404)
          .json({ message: "Invitation not found", code: "INVITATION_NOT_FOUND" });
      }

      if (invitation.status !== "pending") {
        return res.status(400).json({
          message: `Invitation has been ${invitation.status}`,
          code: "INVITATION_NOT_PENDING",
        });
      }

      if (new Date() > invitation.expiresAt) {
        return res
          .status(400)
          .json({ message: "Invitation has expired", code: "INVITATION_EXPIRED" });
      }

      // Check if user already exists
      const existingUser = await storage.getUserByEmail(invitation.email);
      if (existingUser) {
        return res.status(400).json({
          message: "User already exists with this email",
          code: "EMAIL_ALREADY_REGISTERED",
        });
      }

      // Create user with appropriate userType from invitation.
      // Only pass passwordHash — never the raw password.
      const passwordHash = await bcrypt.hash(password, 10);
      const user = await storage.createUser({
        email: invitation.email,
        name,
        isAdmin: invitation.role === "staff" || invitation.userType === "admin",
        userType: invitation.userType || "client",
        passwordHash,
      } as unknown as Parameters<typeof storage.createUser>[0]);

      // If company associated, add user to company and set company type
      if (invitation.companyId) {
        await storage.createCompanyUser({
          companyId: invitation.companyId,
          userId: user.id,
          role: "owner", // Client users are owners of their company view
        });

        // Set company type based on user type (client companies are managed by NR)
        if (invitation.userType === "client") {
          await storage.updateCompany(invitation.companyId, {
            companyType: "client",
          });
        }
      }

      // Mark invitation as accepted
      await storage.updateInvitation(invitation.id, {
        status: "accepted",
        acceptedAt: new Date(),
      });

      // Log activity
      await storage.createActivityLog({
        userId: user.id,
        companyId: invitation.companyId || null,
        action: "create",
        entityType: "user",
        entityId: user.id,
        description: `User registered via invitation: ${user.email}`,
      });

      const { token: jwtToken, refreshToken } = await issueAuthTokens(req, res, user);

      res.json({ user: publicUser(user), token: jwtToken, refreshToken });
    })
  );

  // Mount all auth routes under /api
  app.use("/api", router);
}

/** OAuth providers + SAML capability, for the login page and the admin endpoint. */
export function ssoStatus() {
  const saml = getCapability("saml");
  return {
    providers: getOAuthProviderInfo().map((p) => ({
      id: p.id,
      label: p.label,
      configured: p.configured,
      status: p.configured ? "live" : "disabled",
    })),
    saml: {
      id: "saml",
      // No SAML implementation exists yet: even with IdP metadata in env the
      // flow is not built, so the status stays requires_external.
      status: "requires_external" as const,
      implemented: false,
      configuredEnv: saml.status === "live",
      label: saml.label,
      externalAction: saml.externalAction,
    },
  };
}
