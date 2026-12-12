/**
 * R4-01: a platform admin (users.is_admin) must have MFA enrolled before any /api route except
 * /api/auth/*, the CSRF token and health answers. E2E scripts that promote a synthetic user to
 * admin call enrollAdminMfa() right after the promotion, then sign in again with signInWithMfa()
 * (browser sessions) or use the token it returns (Bearer API calls).
 *
 * Enrolment goes through the real API. Sign-in afterwards uses one of the ten single-use
 * recovery codes returned at enrolment, so no TOTP clock handling is needed.
 */
import { generateSync } from "otplib";

async function call(base, method, path, body, token) {
  const res = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, body: json };
}

/** Enrols MFA for an existing (already promoted) user. Returns the MFA-fresh token + recovery codes. */
export async function enrollAdminMfa(base, email, password) {
  const login = await call(base, "POST", "/api/auth/login", { email, password });
  if (login.status >= 300 || !login.body.token) {
    throw new Error(`admin MFA enrol: login ${login.status} ${JSON.stringify(login.body)}`);
  }
  const start = await call(base, "POST", "/api/auth/mfa/enroll", {}, login.body.token);
  if (start.status !== 200 || !start.body.secret) {
    throw new Error(`admin MFA enrol: start ${start.status} ${JSON.stringify(start.body)}`);
  }
  const confirm = await call(
    base,
    "POST",
    "/api/auth/mfa/enroll/confirm",
    { code: generateSync({ secret: start.body.secret }) },
    login.body.token
  );
  if (confirm.status !== 200 || !confirm.body.token) {
    throw new Error(`admin MFA enrol: confirm ${confirm.status} ${JSON.stringify(confirm.body)}`);
  }
  return { token: confirm.body.token, recoveryCodes: [...confirm.body.recoveryCodes] };
}

/**
 * Password sign-in for an MFA user. `post(path, body)` returns `{ status, body }` and keeps the
 * cookie jar (a Playwright request context, or a fetch wrapper). Spends one recovery code.
 */
export async function signInWithMfa(post, email, password, recoveryCodes) {
  const login = await post("/api/auth/login", { email, password });
  if (login.status >= 300) throw new Error(`login ${email}: ${login.status}`);
  if (!login.body.mfaRequired) return login;
  const code = recoveryCodes.shift();
  if (!code) throw new Error(`no recovery codes left for ${email}`);
  const verified = await post("/api/auth/mfa/verify-login", {
    mfaToken: login.body.mfaToken,
    code,
  });
  if (verified.status >= 300) {
    throw new Error(`MFA sign-in ${email}: ${verified.status} ${JSON.stringify(verified.body)}`);
  }
  return verified;
}

/** Adapter: a Playwright APIRequestContext as the `post` signInWithMfa expects. */
export function playwrightPost(request, base) {
  return async (path, data) => {
    const res = await request.post(`${base}${path}`, { data });
    return { status: res.status(), body: await res.json().catch(() => ({})) };
  };
}
