// @vitest-environment jsdom
/**
 * T-916 review fixes on the Security settings page: Cancel clears the 2FA dialogs' fields, the tab
 * falls back to "My account" when the company policy goes away, and a regenerated set of recovery
 * codes closes its dialog and shows.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const h = vi.hoisted(() => ({
  companyId: "c1" as string | null,
  handler: (_m: string, _u: string): unknown => null as unknown,
}));
vi.mock("../../client/src/lib/securityApi", async (orig) => ({
  ...(await orig<typeof import("../../client/src/lib/securityApi")>()),
  securityFetch: async (m: string, u: string) => {
    const r = await h.handler(m, u);
    if (r instanceof Error) throw r;
    return r;
  },
}));
vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: h.companyId, company: null, isLoading: false }),
}));
vi.mock("../../client/src/components/layout/SettingsLayout", () => ({
  SettingsLayout: ({ children }: { children: unknown }) =>
    createElement("div", null, children as never),
}));
vi.mock("../../client/src/pages/security/ChangePasswordCard", () => ({
  ChangePasswordCard: () => null,
}));
vi.mock("../../client/src/components/ui/date-picker", () => ({
  DatePicker: () => createElement("input"),
}));

beforeAll(async () => {
  await loadLocale("en");
});

let root: Root | null = null;
let node: HTMLDivElement | null = null;
let client: QueryClient;
afterEach(async () => {
  if (root) await act(async () => root!.unmount());
  node?.remove();
  document.body.innerHTML = "";
  root = null;
  node = null;
  h.companyId = "c1";
  useI18n.setState({ locale: "en" });
});

const settle = async (n = 15) => {
  for (let i = 0; i < n; i++)
    await act(async () => void (await new Promise((r) => setTimeout(r, 10))));
};

async function mount() {
  const { default: Page } = await import("../../client/src/pages/SecuritySettings");
  client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  node = document.createElement("div");
  document.body.appendChild(node);
  root = createRoot(node);
  const { hook } = memoryLocation({ path: "/settings/security" });
  const render = () =>
    act(async () => {
      root!.render(
        createElement(
          QueryClientProvider,
          { client },
          createElement(Router, { hook }, createElement(Page))
        )
      );
    });
  await render();
  await settle();
  return render;
}

const tid = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const byId = (id: string) => document.getElementById(id) as HTMLInputElement | null;
const click = async (el: Element | null | undefined) => {
  expect(el).toBeTruthy();
  await act(async () => {
    el!.dispatchEvent(new MouseEvent("click", { bubbles: true }));
  });
  await settle(3);
};
const cancelIn = (dialogId: string) =>
  [...tid(dialogId)!.querySelectorAll("button")].find((b) => b.textContent === "Cancel");
async function type(el: HTMLInputElement, value: string) {
  const set = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
  await act(async () => {
    set.call(el, value);
    el.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

describe("Security settings page", () => {
  it("clears the turn-off 2FA fields when Cancel is pressed", async () => {
    h.handler = (m, u) => baseHandlerSync(m, u, true);
    await mount();
    await click(tid("button-mfa-disable-open"));
    await type(byId("disable-password")!, "hunter2");
    await type(byId("disable-code")!, "123456");
    expect(byId("disable-password")!.value).toBe("hunter2");
    await click(cancelIn("dialog-mfa-disable"));
    expect(tid("dialog-mfa-disable")).toBeNull();
    await click(tid("button-mfa-disable-open"));
    expect(byId("disable-password")!.value).toBe("");
    expect(byId("disable-code")!.value).toBe("");
  });

  it("hides the company tabs and policy select from a member without settings permission", async () => {
    h.handler = (m, u) => baseHandlerSync(m, u, false);
    await mount();
    expect(tid("page-security-settings")).toBeTruthy();
    expect(tid("tabs-security")).toBeNull();
    expect(tid("select-mfa-policy")).toBeNull();
  });

  it("shows the account panel when the company policy goes from present to missing", async () => {
    h.handler = (m, u) => baseHandlerSync(m, u, true);
    const render = await mount();
    expect(tid("tabs-security")).toBeTruthy();
    const company = tid("tab-security-company")!;
    await act(async () => {
      company.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
      company.dispatchEvent(new MouseEvent("click", { bubbles: true }));
      company.focus();
    });
    await settle(3);
    // Switch company in place: the new company's policy is not loaded yet.
    h.companyId = "c2";
    h.handler = () => new Promise(() => {}) as never;
    await render();
    await settle(3);
    expect(tid("tabs-security")).toBeNull();
    const panel = document.querySelector('[role="tabpanel"][data-state="active"]');
    expect(panel).toBeTruthy();
    expect(panel!.querySelector('[data-testid="badge-mfa"]')).toBeTruthy();
  });

  it("closes the regenerate dialog and shows the new recovery codes", async () => {
    h.handler = (m, u) => baseHandlerSync(m, u, true);
    await mount();
    await click(tid("button-mfa-regenerate-open"));
    await type(byId("regen-code")!, "123456");
    await click(tid("button-mfa-regenerate"));
    await settle();
    expect(tid("dialog-mfa-regenerate")).toBeNull();
    expect(tid("recovery-codes")?.textContent).toContain("AAAA-1111");
  });
});

// The securityFetch mock is synchronous, so build the response table up front.
let SecErr: typeof import("../../client/src/lib/securityApi").SecurityApiError;
beforeAll(async () => {
  SecErr = (await import("../../client/src/lib/securityApi")).SecurityApiError;
});
function baseHandlerSync(m: string, u: string, policyOk: boolean): unknown {
  if (u === "/api/auth/security/overview")
    return {
      mfa: { enabled: true, pendingEnrollment: false, recoveryCodesRemaining: 8 },
      mfaRequiredByCompanies: [],
      emailVerification: { verified: true, enforced: false, graceEndsAt: null, restricted: false },
    };
  if (u === "/api/auth/sessions") return { sessions: [] };
  if (u === "/api/auth/login-history") return { events: [] };
  if (u.endsWith("/security/policy") && m === "GET")
    return policyOk ? { requireMfa: "none", uncovered: 0 } : new SecErr("no", 403, null, null);
  if (u.includes("/audit-log")) return { events: [] };
  if (u === "/api/auth/mfa/recovery-codes") return { recoveryCodes: ["AAAA-1111", "BBBB-2222"] };
  return null;
}
