import { apiUrl } from "./api";
import { takeBootFetch } from "./bootFetch";
import { rememberLocaleCookie } from "./i18n";
import { clearAuthHint, hasAuthHint, setAuthHint } from "./authHint";
import { clearCsrfToken, withCsrfHeader } from "./csrf";
import { clearAllCaches, clearPwaSessionMarker, rotatePwaSessionMarker } from "./pwa";
import { portalRequestHeaders, setSelectedPortalAccount } from "./portal-state";
import type { CompanyRole, Permission } from "@shared/permissions";

export {
  COMPANY_ROLES,
  COMPANY_ROLE_LABELS,
  COMPANY_ROLE_DESCRIPTIONS,
  roleHasPermission,
} from "@shared/permissions";
export type { CompanyRole, Permission } from "@shared/permissions";
export { getSelectedPortalAccount, setSelectedPortalAccount } from "./portal-state";

/**
 * The signed-in user's access in one company, from
 * GET /api/companies/:companyId/team/me. The server enforces every
 * permission (server/middleware/companyRolePolicy.ts); the UI uses this only
 * to hide or disable actions the user cannot take.
 */
export interface CompanyAccess {
  role: CompanyRole | null;
  permissions: Permission[];
  grantableRoles: CompanyRole[];
  viaFirmAccess: boolean;
  /** E2: the signed-in user, and whether they are the company's only member (maker-checker). */
  userId?: string;
  soleMember?: boolean;
}

/** UI gating helper: true when `access` includes `permission`. */
export function canPerform(
  access: CompanyAccess | null | undefined,
  permission: Permission
): boolean {
  return !!access && access.permissions.includes(permission);
}

export function companyAccessQueryKey(companyId: string | null | undefined) {
  return ["/api/companies", companyId, "team", "me"] as const;
}

const TOKEN_KEY = "auth_token";
const USER_KEY = "auth_user";
const ACTIVE_COMPANY_KEY = "muhasib_active_company_id";
// The sign-in hint lives in ./authHint (dependency-free, so the startup bundle can
// read it without pulling in the permission model).
export { AUTH_HINT_KEY, clearAuthHint, hasAuthHint, setAuthHint } from "./authHint";

export function getToken(): string | null {
  return null;
}

export function setToken(token: string): void {
  void token;
  rememberLocaleCookie();
  rotatePwaSessionMarker();
  window.dispatchEvent(new Event("auth:login"));
}

export function removeToken(): void {
  clearAuthHint();
  localStorage.removeItem(TOKEN_KEY);
  localStorage.removeItem(USER_KEY);
  localStorage.removeItem(ACTIVE_COMPANY_KEY);
  setSelectedPortalAccount(null);
  clearCsrfToken();
  clearPwaSessionMarker();
  void clearAllCaches();
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event("auth:logout"));
  }
}

export function setStoredUser(user: any): void {
  void user;
  setAuthHint();
  rotatePwaSessionMarker();
  window.dispatchEvent(new Event("auth:user-updated"));
}

export function isAuthenticated(): boolean {
  return false;
}

export function getAuthHeaders(): Record<string, string> {
  // Auth is cookie-based. Customer-portal calls also say WHICH supplier they act for; the server
  // checks the selection against the user's own active bindings.
  if (typeof window !== "undefined" && window.location.pathname.startsWith("/client-portal")) {
    return portalRequestHeaders();
  }
  return {};
}

let refreshInFlight: Promise<boolean> | null = null;
/** True when the last refresh was refused (400/401/403: also what the server says with no cookie left). */
let lastRefreshRefused = false;
const isDefiniteRefusal = (status: number) => status === 400 || status === 401 || status === 403;

/** A definite "your session is over", not a network error, timeout or 5xx. */
export function lastRefreshWasRefusal(): boolean {
  return lastRefreshRefused;
}

export async function refreshSession(): Promise<boolean> {
  if (!hasAuthHint()) {
    lastRefreshRefused = true;
    return false;
  }
  if (refreshInFlight) return refreshInFlight;

  // Rotation has reuse detection and no grace window: two tabs presenting the same refresh token
  // revoke the whole session. A Web Lock serialises the refresh across tabs; the tab that waits
  // probes first, and if another tab already rotated the cookies it skips the POST.
  lastRefreshRefused = false;
  refreshInFlight = runRefresh().finally(() => {
    refreshInFlight = null;
  });

  return refreshInFlight;
}

const REFRESH_TIMEOUT_MS = 10_000;

async function runRefresh(): Promise<boolean> {
  if (typeof navigator === "undefined" || !navigator.locks) return postRefresh();
  let ran = false;
  try {
    return await navigator.locks.request("auth-refresh", async () => {
      ran = true;
      try {
        if (await sessionIsFresh()) return true;
        return await postRefresh();
      } catch {
        // A stalled or aborted request must release the lock; the session stays as it was.
        return false;
      }
    });
  } catch (err) {
    // The lock itself was refused (e.g. SecurityError in a restricted context): per-tab refresh.
    if (ran) throw err;
    return postRefresh();
  }
}

async function sessionIsFresh(): Promise<boolean> {
  try {
    const res = await fetch(apiUrl("/api/auth/me"), {
      credentials: "include",
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    return res.ok;
  } catch {
    return false;
  }
}

async function postRefresh(): Promise<boolean> {
  {
    let headers = await withCsrfHeader("POST", {});
    const res = await fetch(apiUrl("/api/auth/refresh"), {
      method: "POST",
      credentials: "include",
      headers,
      signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
    });
    if (res.status === 403) {
      clearCsrfToken();
      headers = await withCsrfHeader("POST", {});
      const retry = await fetch(apiUrl("/api/auth/refresh"), {
        method: "POST",
        credentials: "include",
        headers,
        signal: AbortSignal.timeout(REFRESH_TIMEOUT_MS),
      });
      lastRefreshRefused = isDefiniteRefusal(retry.status);
      return retry.ok;
    }
    lastRefreshRefused = isDefiniteRefusal(res.status);
    return res.ok;
  }
}

export async function fetchCurrentUser(): Promise<any | null> {
  // No sign-in hint: this is an anonymous visitor, so do not hit the API.
  if (!hasAuthHint()) return null;
  return loadCurrentUser();
}

/** Unconditional session probe, used by the OAuth callback where the cookie
 * was just set but no hint exists yet. */
export async function probeCurrentUser(): Promise<any | null> {
  return loadCurrentUser();
}

async function loadCurrentUser(): Promise<any | null> {
  const user = await requestCurrentUser();
  if (user) {
    setAuthHint();
    rememberLocaleCookie();
  } else clearAuthHint();
  return user;
}

async function requestCurrentUser(): Promise<any | null> {
  const res =
    (await takeBootFetch(apiUrl("/api/auth/me"))) ??
    (await fetch(apiUrl("/api/auth/me"), {
      credentials: "include",
    }));
  if (res.status === 401) {
    const refreshed = await refreshSession();
    if (!refreshed) return null;
    const retry = await fetch(apiUrl("/api/auth/me"), {
      credentials: "include",
    });
    if (retry.status === 401) return null;
    if (!retry.ok) throw new Error(`Failed to load user: ${retry.status}`);
    return retry.json();
  }
  if (!res.ok) throw new Error(`Failed to load user: ${res.status}`);
  return res.json();
}
