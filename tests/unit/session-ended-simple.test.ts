// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { loadLocale, useI18n } from "@/lib/i18n";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { setAuthHint, clearAuthHint } from "@/lib/authHint";
import { SessionEndedDialog } from "@/components/SessionEndedDialog";
import { toast } from "@/hooks/use-toast";
import { establishAuthenticatedSession } from "@/lib/authSession";
import { resetSessionEndedForTests, sessionEndedJustAnnounced } from "@/lib/session-ended";

vi.mock("@/lib/csrf", () => ({
  withCsrfHeader: async (_m: string, h: Record<string, string>) => ({ ...h, "X-CSRF-Token": "t" }),
  clearCsrfToken: () => undefined,
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const json = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

let root: Root;
let container: HTMLDivElement;
let fetchMock: ReturnType<typeof vi.fn>;
let me: () => Response;
let saveOk = false;
const calls = (suffix: string) =>
  fetchMock.mock.calls.filter((c) => String(c[0]).endsWith(suffix)).length;

beforeAll(async () => void (await Promise.all([loadLocale("en"), loadLocale("ar")])));
beforeEach(() => {
  useI18n.getState().setLocale("en");
  resetSessionEndedForTests();
  window.history.replaceState({}, "", "/invoices/new");
  setAuthHint();
  queryClient.setQueryData(["/api/auth/me"], { id: "u1" });
  me = () => json(401, {});
  saveOk = false;
  fetchMock = vi.fn(async (url: string) => {
    const u = String(url);
    if (u.endsWith("/api/auth/refresh")) return json(401, {});
    if (u.endsWith("/api/auth/me")) return me();
    return saveOk ? json(200, { ok: true }) : json(401, { message: "Unauthorized" });
  });
  vi.stubGlobal("fetch", fetchMock);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  queryClient.clear();
  clearAuthHint();
});

const mount = () => act(async () => root.render(createElement(SessionEndedDialog)));
const dialogs = () => document.querySelectorAll('[data-testid="dialog-session-ended"]');
const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 0))));
const save = () => apiRequest("POST", "/api/invoices", { a: 1 }).catch((e) => e);
const reload = vi.fn();

describe("session ended under an open form (simple)", () => {
  beforeEach(() => {
    reload.mockClear();
    Object.defineProperty(window, "location", {
      configurable: true,
      value: { ...window.location, pathname: "/invoices/new", replace: reload },
    });
  });

  it("opens one dialog with a sign-in link, replays nothing and drops the duplicate toast", async () => {
    await mount();
    const err = await save();
    await flush();
    expect(err).toMatchObject({ status: 401 });
    expect(dialogs()).toHaveLength(1);
    expect(document.body.textContent).toContain(
      "Your session has ended. What you've typed is still here. Sign in in a new tab, then come back and save again."
    );
    const link = document.querySelector<HTMLAnchorElement>(
      '[data-testid="link-session-ended-sign-in"]'
    )!;
    expect([link.getAttribute("href"), link.target]).toEqual(["/login", "_blank"]);
    expect(calls("/api/invoices")).toBe(1);
    expect(sessionEndedJustAnnounced()).toBe(true);
    expect(toast({ title: "x", variant: "destructive" }).id).toBeDefined();
  });

  it("Close keeps the form; Arabic copy is natural", async () => {
    useI18n.getState().setLocale("ar");
    await mount();
    await save();
    await flush();
    expect(document.body.textContent).toContain("انتهت جلستك");
    await act(async () =>
      document.querySelector<HTMLElement>('[data-testid="button-session-ended-close"]')!.click()
    );
    expect(dialogs()).toHaveLength(0);
  });

  it("next save, same person: sends normally and forgets the flag", async () => {
    await mount();
    await save();
    me = () => json(200, { id: "u1" });
    saveOk = true;
    expect(await save()).toEqual({ ok: true });
    expect(calls("/api/invoices")).toBe(2);
    expect(await save()).toEqual({ ok: true });
    expect(calls("/api/auth/me")).toBe(1); // flag forgotten: no second check
  });

  it("next save, someone else: sends nothing and restarts at /dashboard", async () => {
    await mount();
    await save();
    me = () => json(200, { id: "u2" });
    const err = await save();
    expect(err).toMatchObject({ status: 401 });
    expect(calls("/api/invoices")).toBe(1);
    expect(reload).toHaveBeenCalledWith("/dashboard");
  });

  it("next save, still signed out: dialog again; check failed: ordinary error, flag kept", async () => {
    await mount();
    await save();
    await act(async () =>
      document.querySelector<HTMLElement>('[data-testid="button-session-ended-close"]')!.click()
    );
    await save();
    await flush();
    expect(dialogs()).toHaveLength(1);
    me = () => {
      throw new TypeError("offline");
    };
    expect(await save()).toMatchObject({ status: 0 });
    me = () => json(200, { id: "u2" });
    await save();
    expect(reload).toHaveBeenCalledTimes(1); // the flag was kept through the failed check
    expect(calls("/api/invoices")).toBe(1);
  });

  it("an in-page sign-in as someone else forgets the flag (their save is not reloaded)", async () => {
    await mount();
    await save();
    Object.defineProperty(navigator, "serviceWorker", {
      configurable: true,
      value: { controller: null },
    });
    me = () => json(200, { id: "u2" });
    await establishAuthenticatedSession({ id: "u2" });
    saveOk = true;
    expect(await save()).toEqual({ ok: true });
    expect(reload).not.toHaveBeenCalled();
  });

  it("nobody at first: one refresh, then asks again before showing the dialog", async () => {
    await mount();
    await save();
    const refreshesBefore = calls("/api/auth/refresh");
    let asked = 0;
    me = () => (++asked === 1 ? json(401, {}) : json(200, { id: "u1" }));
    fetchMock.mockImplementation(async (url: string) => {
      const u = String(url);
      if (u.endsWith("/api/auth/refresh")) return json(200, {});
      if (u.endsWith("/api/auth/me")) return me();
      return json(200, { ok: true });
    });
    expect(await save()).toEqual({ ok: true });
    expect(calls("/api/auth/refresh") - refreshesBefore).toBe(1);
  });

  it("without a mounted dialog the caller's toast is kept", async () => {
    await save();
    expect(sessionEndedJustAnnounced()).toBe(false);
  });

  it("no dialog for reads, auth endpoints, public pages, visitors, background saves or portal accounts", async () => {
    await mount();
    await apiRequest("GET", "/api/invoices").catch(() => null);
    await apiRequest("POST", "/api/auth/login", {}).catch(() => null);
    await apiRequest("PATCH", "/api/notifications/n1/read").catch(() => null);
    await apiRequest("POST", "/api/invoices", {}, undefined, { background: true }).catch(
      () => null
    );
    await apiRequest("POST", "/api/client-portal/messages", {}).catch(() => null);
    queryClient.setQueryData(["/api/auth/me"], { id: "p1", userType: "client_portal" });
    await save();
    queryClient.clear();
    clearAuthHint();
    await save();
    await flush();
    expect(dialogs()).toHaveLength(0);
    expect(calls("/api/auth/me")).toBe(0);
  });

  it("a network error on refresh is the ordinary error (no dialog)", async () => {
    await mount();
    fetchMock.mockImplementation(async (url: string) =>
      String(url).endsWith("/api/auth/refresh") ? json(503, {}) : json(401, {})
    );
    await save();
    await flush();
    expect(dialogs()).toHaveLength(0);
  });
});
