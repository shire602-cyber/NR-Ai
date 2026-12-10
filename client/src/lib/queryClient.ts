import { QueryClient, QueryFunction } from "@tanstack/react-query";
import { getAuthHeaders, hasAuthHint, lastRefreshWasRefusal, refreshSession } from "./auth";
import { apiUrl } from "./api";
import { takeBootFetch } from "./bootFetch";
import { withCsrfHeader, clearCsrfToken } from "./csrf";
import { isOnline } from "./pwa";
import {
  ensureServerErrorCopy,
  localizeApiError,
  localizeApiErrorByStatus,
} from "./validation-messages";
import { useI18n } from "./i18n";
import offlineAr from "../locales/offline/ar.json";
import offlineEn from "../locales/offline/en.json";
import { announcePlanLimit } from "./plan-limit";
import { createQueryCache } from "./queryReadState";
import {
  clearRevokedPortalSelection,
  getPortalAccountSelection,
  portalRequestHeaders,
} from "./portal-state";
import {
  PERIOD_LOCK_REASON_HEADER,
  askLockReason,
  encodeLockReason,
  isOverridableSoftLock,
} from "./period-lock-reason";

import { askStepUp, isStepUpBody } from "./mfa-step-up";
import {
  announceSessionEnded,
  clearSessionFlag,
  flaggedUser,
  isSessionEndedCandidate,
  isSessionFlagged,
  whoIsSignedIn,
} from "./session-ended";

/** Error that carries the HTTP status code — used to decide retry behaviour. */
export class ApiError extends Error {
  constructor(
    message: string,
    public readonly status: number,
    /** Parsed JSON error body (code, issues, details, ...) when the server sent one. */
    public readonly body?: Record<string, unknown>,
    /** The server's own message, unchanged (`message` is Arabic for known errors in Arabic mode). */
    public readonly rawMessage: string = message
  ) {
    super(message);
    this.name = "ApiError";
  }
}

/** Preparation failed before the mutation was submitted. */
export class ApiRequestNotSentError extends ApiError {
  constructor(message: string) {
    super(message, 0);
    this.name = "ApiRequestNotSentError";
  }
}

async function throwIfResNotOk(res: Response, portalSelection?: string | null) {
  if (!res.ok) {
    let errorMessage = res.statusText;
    let body: Record<string, unknown> | undefined;
    try {
      const contentType = res.headers.get("content-type");
      if (contentType && contentType.includes("application/json")) {
        const json = await res.json();
        if (json && typeof json === "object") body = json;
        errorMessage = json.message || json.error || JSON.stringify(json);
      } else {
        const text = await res.text();
        // If it's HTML, just use the status
        if (text.includes("<!DOCTYPE") || text.includes("<html")) {
          errorMessage = `${res.status}: ${res.statusText}`;
        } else {
          errorMessage = text.substring(0, 200);
        }
      }
    } catch {
      errorMessage = res.statusText;
    }
    if (
      portalSelection !== undefined &&
      res.status === 403 &&
      body?.code === "PORTAL_ACCESS_REVOKED"
    ) {
      clearRevokedPortalSelection(
        portalSelection,
        typeof body.supplierName === "string" ? body.supplierName : null
      );
    }
    // E3 (J2-r3): the localised error copy lives in `forms`, which public routes do not load.
    await ensureServerErrorCopy();
    // WQ7: a plan refusal (402/403 with a plan code) also opens the upgrade prompt.
    announcePlanLimit(body);
    // Arabic never shows the server's English: a known code has catalog copy, anything else a
    // sentence for its status.
    throw new ApiError(
      localizeApiError(body) ?? localizeApiErrorByStatus(res.status, errorMessage) ?? errorMessage,
      res.status,
      body,
      errorMessage
    );
  }
}

async function parseResponseBody(res: Response): Promise<any> {
  if (res.status === 204 || res.status === 205 || res.headers.get("content-length") === "0") {
    return null;
  }

  const text = await res.text();
  if (!text) return null;

  const contentType = res.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return JSON.parse(text);
  }

  return text;
}

async function isCsrfInvalidResponse(res: Response): Promise<boolean> {
  if (res.status !== 403) return false;
  try {
    const json = await res.clone().json();
    return json?.code === "CSRF_INVALID";
  } catch {
    return false;
  }
}

/** Writes are refused while offline: nothing stores or replays them. */
const MUTATING_METHODS = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** Imported eagerly: an offline client cannot fetch a lazy namespace chunk. */
const offlineWriteMessage = () =>
  (useI18n.getState().locale === "ar" ? offlineAr : offlineEn)["offline.writeNotSent"];

async function buildRequestHeaders(
  method: string,
  data: unknown,
  authHeaders: Record<string, string>
): Promise<Record<string, string>> {
  let headers: Record<string, string> = {
    ...authHeaders,
  };

  if (data !== undefined) {
    headers["Content-Type"] = "application/json";
  }

  // Cookie-session requests need CSRF tokens; Bearer requests are exempt server-side.
  if (!headers.Authorization) {
    headers = await withCsrfHeader(method, headers);
  }

  return headers;
}

/** Multipart and binary portal requests use the same selection and revocation handling. */
export async function fetchPortalResource(path: string, init?: RequestInit): Promise<Response> {
  const headers = new Headers(init?.headers ?? portalRequestHeaders());
  const res = await fetch(apiUrl(path), { ...init, credentials: "include", headers });
  await throwIfResNotOk(res, headers.get("X-Portal-Account"));
  return res;
}

const PORTAL_API_PREFIX = /^\/api\/client-portal\//;

/** The cache and request use the same supplier even if a retry runs after a selection change. */
export function portalQuery<T = any>(
  path: `/api/client-portal/${string}`,
  selection = getPortalAccountSelection()
) {
  return {
    queryKey: [path.replace(PORTAL_API_PREFIX, "portal-"), selection] as const,
    // Reading `signal` lets React Query abort the request once its last observer leaves.
    queryFn: ({ signal }: { signal?: AbortSignal } = {}): Promise<T> =>
      requestWithHeaders("GET", path, undefined, portalRequestHeaders(selection), undefined, {
        signal,
      }),
  };
}

export function apiRequest(
  method: string,
  url: string,
  data?: unknown | undefined,
  /** Extra request headers, e.g. `X-Period-Lock-Reason` for an audited soft-lock override. */
  extraHeaders?: Record<string, string>,
  options?: {
    queueWhenOffline?: boolean;
    keepalive?: boolean;
    signal?: AbortSignal;
    /** A save nobody watches (mark read, autosave): a 401 never opens the sign-in dialog. */
    background?: boolean;
    /** Called with the final response headers before the body is parsed (e.g. `X-Next-Cursor`). */
    onResponseHeaders?: (headers: Headers) => void;
  }
): Promise<any> {
  const authHeaders = PORTAL_API_PREFIX.test(url) ? portalRequestHeaders() : getAuthHeaders();
  return requestWithHeaders(method, url, data, authHeaders, extraHeaders, options);
}

async function requestWithHeaders(
  method: string,
  url: string,
  data: unknown,
  authHeaders: Record<string, string>,
  extraHeaders?: Record<string, string>,
  options?: {
    queueWhenOffline?: boolean;
    keepalive?: boolean;
    signal?: AbortSignal;
    /** A save nobody watches (mark read, autosave): a 401 never opens the sign-in dialog. */
    background?: boolean;
    /** Called with the final response headers before the body is parsed (e.g. `X-Next-Cursor`). */
    onResponseHeaders?: (headers: Headers) => void;
  }
): Promise<any> {
  const withExtra = (h: Record<string, string>) => (extraHeaders ? { ...h, ...extraHeaders } : h);
  const upperMethod = method.toUpperCase();
  const isMutation = MUTATING_METHODS.has(upperMethod);
  if (isMutation && isSessionFlagged() && sessionCandidate(url, upperMethod, options)) {
    await checkFlaggedSession(); // throws unless it is still the same person
  }
  const immediateOnly = isMutation && options?.queueWhenOffline === false;
  if (immediateOnly && !isOnline()) throw new ApiRequestNotSentError(offlineWriteMessage());

  // The connection can drop while headers are prepared: a write is then refused, not sent; reads
  // go to the network and surface its error. Call this synchronously just before a send, with no
  // await in between, so nothing queued can run between the check and the dispatch.
  const throwIfOffline = () => {
    if (!isMutation || isOnline()) return;
    if (immediateOnly) throw new ApiRequestNotSentError(offlineWriteMessage());
    throw new ApiError(offlineWriteMessage(), 0);
  };

  // The catch covers preparation only, never a send.
  const prepareHeaders = async (prepare: () => Promise<Record<string, string>>) => {
    try {
      return await prepare();
    } catch (error) {
      throwIfOffline();
      if (immediateOnly) throw new ApiRequestNotSentError("Could not prepare the request.");
      throw error;
    }
  };

  let headers = await prepareHeaders(async () =>
    withExtra(await buildRequestHeaders(method, data, authHeaders))
  );

  const fullUrl = apiUrl(url);
  const body = data !== undefined ? JSON.stringify(data) : undefined;

  const send = (requestHeaders: Record<string, string>) =>
    fetch(fullUrl, {
      method,
      headers: requestHeaders,
      body,
      credentials: "include",
      keepalive: options?.keepalive,
      signal: options?.signal,
    });

  throwIfOffline();
  let res = await send(headers);

  if (res.status === 401) {
    const refreshed = await refreshSession();
    if (refreshed) {
      headers = withExtra(await buildRequestHeaders(method, data, authHeaders));
      res = await send(headers);
    } else if (lastRefreshWasRefusal() && sessionCandidate(url, upperMethod, options)) {
      // The session ended under an open form: say so once (the save is not replayed).
      announceSessionEnded(currentUser()?.id ?? null);
    }
  }

  // A CSRF token can expire or be dropped during a deploy/cookie rotation.
  // Refetch once and replay the mutation so onboarding and other form saves
  // recover without making the user refresh the whole app.
  if (await isCsrfInvalidResponse(res)) {
    clearCsrfToken();
    const retryHeaders = await prepareHeaders(() => withCsrfHeader(method, { ...headers }));
    throwIfOffline();
    res = await send(retryHeaders);
    if (await isCsrfInvalidResponse(res)) {
      clearCsrfToken();
    }
  }

  // X5 (J1 D3): a soft-locked period the user may override: ask for a reason, replay once.
  if (res.status === 403 && MUTATING_METHODS.has(upperMethod)) {
    const lockBody = await softLockBody(res);
    if (lockBody) {
      const reason = await askLockReason(lockBody);
      if (reason) {
        const lockHeaders = withExtra(await buildRequestHeaders(method, data, authHeaders));
        lockHeaders[PERIOD_LOCK_REASON_HEADER] = encodeLockReason(reason);
        res = await send(lockHeaders);
      }
    }
  }

  // T-250: a sensitive route needs a fresh second-factor check: prompt once, replay once. The
  // step-up may re-issue a Bearer token, so the replay reads the current auth headers.
  if (res.status === 403 && (await isStepUpResponse(res)) && (await askStepUp())) {
    const freshAuth = PORTAL_API_PREFIX.test(url) ? authHeaders : getAuthHeaders();
    const stepUpHeaders = await prepareHeaders(async () =>
      withExtra(await buildRequestHeaders(method, data, freshAuth))
    );
    throwIfOffline();
    res = await send(stepUpHeaders);
  }

  await throwIfResNotOk(
    res,
    PORTAL_API_PREFIX.test(url) ? new Headers(headers).get("X-Portal-Account") : undefined
  );
  options?.onResponseHeaders?.(res.headers);
  return parseResponseBody(res);
}

const currentUser = () =>
  queryClient.getQueryData<{ id?: string; userType?: string }>(["/api/auth/me"]);

const sessionCandidate = (
  url: string,
  method: string,
  options?: { keepalive?: boolean; background?: boolean }
) =>
  isSessionEndedCandidate({
    url,
    method,
    keepalive: options?.keepalive,
    background: options?.background,
    user: currentUser(),
    hasAuthHint: hasAuthHint(),
  });

/**
 * After a session-ended refusal the next save asks who is signed in first: the same person sends
 * normally (flag forgotten), someone else sends nothing and the tab restarts, still signed out
 * shows the dialog again, a failed check is an ordinary error and keeps the flag.
 */
async function checkFlaggedSession(): Promise<void> {
  let who: { id?: string } | null;
  try {
    who = await whoIsSignedIn();
    // Nobody: try the refresh once (another tab may have signed in) and ask again.
    if (!who && (await refreshSession())) who = await whoIsSignedIn();
  } catch {
    throw new ApiError(offlineWriteMessage(), 0);
  }
  if (!who) {
    announceSessionEnded(flaggedUser());
    throw new ApiError("Not signed in", 401);
  }
  if (flaggedUser() && who.id === flaggedUser()) return clearSessionFlag();
  clearSessionFlag();
  window.location.replace("/dashboard");
  throw new ApiError("The signed-in account changed.", 401);
}

async function isStepUpResponse(res: Response): Promise<boolean> {
  try {
    return isStepUpBody(await res.clone().json());
  } catch {
    return false;
  }
}

async function softLockBody(res: Response): Promise<Record<string, unknown> | undefined> {
  try {
    const json = await res.clone().json();
    return isOverridableSoftLock(json) ? json : undefined;
  } catch {
    return undefined;
  }
}

const ANONYMOUS_SKIP_KEYS = new Set(["/api/companies", "/api/auth/me"]);

type UnauthorizedBehavior = "returnNull" | "throw";
export const getQueryFn: <T>(options: { on401: UnauthorizedBehavior }) => QueryFunction<T> =
  ({ on401: unauthorizedBehavior }) =>
  async (context) => {
    const { queryKey } = context;
    const url = apiUrl(queryKey.join("/") as string);
    // R18-04: anonymous visitors have no session, so skip the bootstrap probes
    // that would only produce 401 console noise. This resolves exactly as the
    // 401 would have (null / thrown 401) WITHOUT caching a successful empty
    // result, so the first query after sign-in still fetches the real data.
    if (!hasAuthHint() && ANONYMOUS_SKIP_KEYS.has(queryKey.join("/") as string)) {
      if (unauthorizedBehavior === "returnNull") return null as never;
      throw new ApiError("Not signed in", 401);
    }
    // `context.signal` is read only where it is needed: reading it tells react-query to abort the
    // query when its last observer leaves, which would waste an adopted boot response.
    const send = () =>
      fetch(url, {
        credentials: "include",
        headers: getAuthHeaders(),
        signal: context.signal,
      });
    let res = (await takeBootFetch(url)) ?? (await send());

    if (res.status === 401) {
      // The refresh is shared by every caller, so cancelling this query must not cancel it.
      const refreshed = await refreshSession();
      if (refreshed) {
        if (context.signal?.aborted) {
          throw new DOMException("The request was cancelled.", "AbortError");
        }
        res = await send();
      }
    }

    if (unauthorizedBehavior === "returnNull" && res.status === 401) {
      return null;
    }

    await throwIfResNotOk(res);
    return await parseResponseBody(res);
  };

/**
 * After a write: cancel in-flight reads for the affected queries (a GET that started before the
 * write must not land afterwards), then invalidate so they refetch. Not awaited: the caller closes
 * its dialog and toasts straight away.
 */
export function refreshAfterWrite(queryKey: readonly unknown[]): void {
  void queryClient
    .cancelQueries({ queryKey })
    .then(() => queryClient.invalidateQueries({ queryKey }));
}

// Don't retry client errors (4xx) — only retry network failures and 5xx
function shouldRetry(failureCount: number, error: unknown): boolean {
  if (error instanceof ApiError && error.status >= 400 && error.status < 500) {
    return false;
  }
  return failureCount < 3;
}

// staleTime: Infinity means a query never re-fetches on its own — fine for
// truly static reference data, but for the lists/dashboards we render it
// freezes the UI on whatever was first loaded. Default to 1 minute fresh +
// 10 minutes in cache (gcTime), so:
//   • repeated mounts of the same screen reuse the cache without a network
//     round-trip,
//   • after 60s a focus/refetch updates the data,
//   • a screen the user comes back to within 10 minutes paints instantly.
// Mutations still call queryClient.invalidateQueries to force-refresh after
// writes, so freshness guarantees don't depend on the timer alone.
export const queryClient = new QueryClient({
  queryCache: createQueryCache(),
  defaultOptions: {
    queries: {
      queryFn: getQueryFn({ on401: "throw" }),
      refetchInterval: false,
      refetchOnWindowFocus: false,
      refetchOnReconnect: true,
      staleTime: 60_000,
      gcTime: 10 * 60_000,
      retry: shouldRetry,
      retryDelay: (attemptIndex) => Math.min(1000 * 2 ** attemptIndex, 30_000),
    },
    mutations: {
      retry: false,
    },
  },
});
