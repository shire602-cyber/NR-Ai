/**
 * Session ended while a form is open.
 *
 * A save that gets a 401 after the one refresh attempt was definitely refused opens
 * SessionEndedDialog (sign in in a new tab, then save again). The save is never replayed. The
 * refused tab is "flagged": its next save first asks /api/auth/me who is signed in (see
 * checkFlaggedSession in queryClient.ts) so a different person's session is never used for it.
 * Nothing is held or blocked otherwise.
 */
import { apiUrl } from "./api";

/** Sign-in, sign-up, reset, verification, refresh, MFA and public endpoints answer 401 for their own reasons. */
const NON_SESSION_API = /^\/api\/(auth|public|oauth|portal|client-portal)\//;
/** Pages where nobody is signed in to the workspace (public site, auth and token pages). */
const PUBLIC_PATH =
  /^\/(?:$|login|register|auth|forgot-password|reset-password|verify-email|services|view|portal|client-portal|trust|help|migration-guides|demo|privacy|terms|cookies|en(?:\/|$)|ar(?:\/|$))/;
/** Saves nobody is watching (mark read, dismiss, preferences): a 401 there never opens the dialog. */
const BACKGROUND_SAVE =
  /\/(notifications(\/|$)|notification-preferences|read-all|read$|dismiss$|shown$|seen$|ping$|heartbeat$)/;

/** How long after the dialog opens the failed save's own error toast is taken to be about it. */
export const SESSION_ENDED_TOAST_WINDOW_MS = 3000;

let opener: (() => void) | null = null;
let flagged = false;
let flaggedUserId: string | null = null;
let lastAnnouncedAt = 0;

if (typeof window !== "undefined") {
  // Signing in or out in this tab settles it: forget the flag.
  const forget = () => {
    flagged = false;
  };
  window.addEventListener("auth:logout", forget);
  window.addEventListener("auth:login", forget);
  // A real sign-in in this tab (login, sign-up, OAuth) fires this one (setStoredUser). It is a
  // same-window event, so another tab's sign-in cannot fire it here.
  window.addEventListener("auth:user-updated", forget);
}

export function registerSessionEndedOpener(fn: () => void): () => void {
  opener = fn;
  return () => {
    if (opener === fn) opener = null;
  };
}

/** Whether a 401 on this request means "the session ended under an open form". */
export function isSessionEndedCandidate(input: {
  url: string;
  method: string;
  keepalive?: boolean;
  /** The cached signed-in user, if any (a visitor or a portal account never gets the dialog). */
  user: { id?: string; userType?: string } | undefined;
  hasAuthHint: boolean;
  background?: boolean;
}): boolean {
  if (!/^(POST|PUT|PATCH|DELETE)$/.test(input.method.toUpperCase())) return false;
  if (input.keepalive || input.background) return false;
  if (!input.hasAuthHint && !input.user) return false;
  if (input.user?.userType === "client_portal") return false;
  const path = input.url.replace(/^https?:\/\/[^/]+/, "").split("?")[0];
  if (NON_SESSION_API.test(path) || BACKGROUND_SAVE.test(path)) return false;
  return typeof window === "undefined" || !PUBLIC_PATH.test(window.location.pathname);
}

/** Open the dialog and flag this tab (remembering who was signed in). */
export function announceSessionEnded(userId: string | null): void {
  flagged = true;
  flaggedUserId = userId;
  if (!opener) return; // no dialog mounted: nothing explains the refusal, so keep the caller's toast
  lastAnnouncedAt = Date.now();
  opener();
}

export function isSessionFlagged(): boolean {
  return flagged;
}
export function flaggedUser(): string | null {
  return flaggedUserId;
}
export function clearSessionFlag(): void {
  flagged = false;
}

/** True right after the dialog opened: the caller's own error toast would repeat it in red. */
export function sessionEndedJustAnnounced(now: number = Date.now()): boolean {
  return lastAnnouncedAt > 0 && now - lastAnnouncedAt < SESSION_ENDED_TOAST_WINDOW_MS;
}

/** Ask who is signed in now: the user, null when signed out; throws when the check itself fails. */
export async function whoIsSignedIn(): Promise<{ id?: string } | null> {
  const res = await fetch(apiUrl("/api/auth/me"), { credentials: "include" });
  if (res.status === 401) return null;
  if (!res.ok) throw new Error(`Session check failed: ${res.status}`);
  return res.json();
}

/** Test seam: forget all state. */
export function resetSessionEndedForTests(): void {
  opener = null;
  flagged = false;
  flaggedUserId = null;
  lastAnnouncedAt = 0;
}
