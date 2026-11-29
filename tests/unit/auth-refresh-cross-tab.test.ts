// @vitest-environment jsdom
/**
 * T-082: refresh-token rotation has reuse detection and no grace window, so two tabs refreshing
 * at once would revoke the session. refreshSession serialises across tabs with a Web Lock and
 * the waiting tab skips its POST when /api/auth/me already succeeds.
 *
 * Two "tabs" are two separate module instances (vi.resetModules) sharing one fake lock manager
 * and one fake server (cookie freshness shared, as it is between real tabs).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/csrf", () => ({
  clearCsrfToken: vi.fn(),
  withCsrfHeader: vi.fn(async (_m: string, h: Record<string, string>) => ({
    ...h,
    "x-csrf-token": "tok",
  })),
}));
vi.mock("@/lib/authHint", () => ({
  hasAuthHint: () => true,
  setAuthHint: vi.fn(),
  clearAuthHint: vi.fn(),
  AUTH_HINT_KEY: "k",
}));

let accessFresh: boolean;
let refreshPosts: number;
let meGets: number;
let csrfHeaders: Array<string | undefined>;
let failNext: "none" | "me" | "refresh";

function installServer() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      if (url.includes("/api/auth/refresh")) {
        if (failNext === "refresh") {
          failNext = "none";
          throw new DOMException("timed out", "TimeoutError");
        }
        refreshPosts++;
        csrfHeaders.push((init?.headers as Record<string, string> | undefined)?.["x-csrf-token"]);
        await Promise.resolve();
        accessFresh = true; // rotation sets fresh cookies shared by every tab
        return { ok: true, status: 200 };
      }
      if (url.includes("/api/auth/me")) {
        meGets++;
        if (failNext === "me") {
          failNext = "none";
          throw new DOMException("timed out", "TimeoutError");
        }
        return { ok: accessFresh, status: accessFresh ? 200 : 401 };
      }
      return { ok: false, status: 404 };
    })
  );
}

/** A minimal navigator.locks: requests with one name run strictly one after another. */
function installLocks() {
  let tail: Promise<unknown> = Promise.resolve();
  const request = vi.fn((_name: string, cb: () => Promise<unknown>) => {
    const run = tail.then(cb);
    tail = run.catch(() => undefined);
    return run;
  });
  Object.defineProperty(navigator, "locks", { value: { request }, configurable: true });
  return request;
}

async function loadTab() {
  vi.resetModules();
  return import("@/lib/auth");
}

beforeEach(() => {
  accessFresh = false;
  refreshPosts = 0;
  meGets = 0;
  csrfHeaders = [];
  failNext = "none";
  installServer();
});
afterEach(() => {
  vi.unstubAllGlobals();
  Reflect.deleteProperty(navigator, "locks");
});

describe("refreshSession across tabs", () => {
  it("posts /refresh once when two tabs refresh at the same moment", async () => {
    const request = installLocks();
    const tabA = await loadTab();
    const tabB = await loadTab();

    const [a, b] = await Promise.all([tabA.refreshSession(), tabB.refreshSession()]);

    expect(a).toBe(true);
    expect(b).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls.every((c) => c[0] === "auth-refresh")).toBe(true);
    expect(refreshPosts).toBe(1); // the second tab's probe succeeded, so it skipped the POST
    expect(meGets).toBe(2); // each tab probes inside its lock turn
    expect(csrfHeaders).toEqual(["tok"]); // CSRF header still sent on the POST
  });

  it("still dedupes calls within one tab", async () => {
    installLocks();
    const tab = await loadTab();
    await Promise.all([tab.refreshSession(), tab.refreshSession()]);
    expect(refreshPosts).toBe(1);
  });

  it("without navigator.locks keeps the per-tab behaviour: no probe, straight POST", async () => {
    expect((navigator as { locks?: unknown }).locks).toBeUndefined();
    const tab = await loadTab();
    const ok = await tab.refreshSession();
    expect(ok).toBe(true);
    expect(meGets).toBe(0);
    expect(refreshPosts).toBe(1);
    expect(csrfHeaders).toEqual(["tok"]);
  });

  it("posts when the probe fails (nobody refreshed yet)", async () => {
    installLocks();
    const tab = await loadTab();
    expect(await tab.refreshSession()).toBe(true);
    expect(meGets).toBe(1);
    expect(refreshPosts).toBe(1);
  });

  it("a timed-out POST releases the lock and clears the in-flight promise", async () => {
    const request = installLocks();
    const tab = await loadTab();
    failNext = "refresh";
    expect(await tab.refreshSession()).toBe(false);
    // Lock released and refreshInFlight cleared: a second call runs and succeeds.
    expect(await tab.refreshSession()).toBe(true);
    expect(request).toHaveBeenCalledTimes(2);
    expect(refreshPosts).toBe(1);
  });

  it("a failed probe in tab B after tab A rotated makes B POST with the current CSRF token", async () => {
    installLocks();
    const tabA = await loadTab();
    const tabB = await loadTab();
    await tabA.refreshSession();
    expect(refreshPosts).toBe(1);
    failNext = "me"; // B's probe throws although the cookies are fresh
    expect(await tabB.refreshSession()).toBe(true);
    expect(refreshPosts).toBe(2);
    expect(csrfHeaders).toEqual(["tok", "tok"]);
  });

  it("falls back to the direct POST when navigator.locks.request itself rejects", async () => {
    const request = installLocks();
    request.mockImplementation(() => Promise.reject(new DOMException("denied", "SecurityError")));
    const tab = await loadTab();
    expect(await tab.refreshSession()).toBe(true);
    expect(refreshPosts).toBe(1);
    expect(meGets).toBe(0);
  });
});
