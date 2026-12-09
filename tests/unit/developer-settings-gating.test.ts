// @vitest-environment jsdom
/**
 * T-344: every api-keys and webhooks route needs settings.company (companyRolePolicy), so the
 * Developer settings page disables its write controls for roles without it, and a list the
 * server refuses (403) shows the load error, never the false "no keys yet" empty state.
 * Renders the real page with the access record that GET /companies/:id/team/me returns per role.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setAuthHint } from "../../client/src/lib/authHint";
import { loadLocale, translateNow, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";
import { permissionsForRole, type CompanyRole } from "../../shared/permissions";
import { COMPANY_ID } from "./helpers/form-harness";

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    company: { id: "c0000000-0000-4000-8000-000000000001" },
    companyId: "c0000000-0000-4000-8000-000000000001",
    isLoading: false,
  }),
}));
vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({
    canAccess: () => true,
    canWrite: () => true,
    getRequiredTier: () => "pro",
  }),
}));
vi.mock("@/components/layout/SettingsLayout", () => ({
  SettingsLayout: ({ children }: { children: unknown }) => children,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const BASE = `/api/companies/${COMPANY_ID}`;
const KEY = {
  id: "k1",
  companyId: COMPANY_ID,
  name: "Ledger sync",
  keyPrefix: "muh_ab12",
  scopes: ["read:invoices"],
  lastUsedAt: null,
  expiresAt: null,
  isActive: true,
  createdAt: "2026-11-01T00:00:00.000Z",
};
const HOOK = {
  id: "w1",
  companyId: COMPANY_ID,
  url: "https://example.test/hook",
  secretLast4: "9f2a",
  events: "invoice.created",
  isActive: true,
  failureCount: 0,
  lastTriggeredAt: null,
  createdAt: "2026-11-01T00:00:00.000Z",
};

let role: CompanyRole;
let listsDenied: boolean;
let DeveloperSettings: (typeof import("../../client/src/pages/DeveloperSettings"))["default"];
let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  (Element.prototype as any).scrollIntoView ??= () => {};
  (Element.prototype as any).hasPointerCapture ??= () => false;
  (Element.prototype as any).releasePointerCapture ??= () => {};
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as any;
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  DeveloperSettings = (await import("../../client/src/pages/DeveloperSettings")).default;
}, 120_000);

afterAll(() => queryClient.clear());

beforeEach(() => {
  queryClient.clear();
  setAuthHint();
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const path = new URL(String(input), "http://localhost").pathname;
      let status = 200;
      let body: unknown = { message: "not found" };
      if (path === `${BASE}/team/me`) {
        body = {
          role,
          permissions: permissionsForRole(role),
          grantableRoles: [],
          viaFirmAccess: false,
        };
      } else if (path === `${BASE}/api-keys` || path === `${BASE}/webhooks`) {
        if (listsDenied) {
          status = 403;
          body = { message: "Forbidden", code: "PERMISSION_DENIED" };
        } else {
          body = path.endsWith("api-keys") ? [KEY] : [HOOK];
        }
      } else {
        status = 404;
      }
      return new Response(JSON.stringify(body), {
        status,
        headers: { "content-type": "application/json" },
      });
    })
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  queryClient.clear();
  vi.unstubAllGlobals();
});

const settle = async () => {
  for (let i = 0; i < 12; i++) await act(async () => new Promise((r) => setTimeout(r, 0)));
};

async function open(r: CompanyRole, denied: boolean, lang: "en" | "ar") {
  role = r;
  listsDenied = denied;
  useI18n.getState().setLocale(lang);
  await act(async () => {
    root.render(
      createElement(QueryClientProvider, { client: queryClient }, createElement(DeveloperSettings))
    );
  });
  await settle();
}

const buttons = () => Array.from(container.querySelectorAll("button")) as HTMLButtonElement[];
const byLabel = (key: string) => {
  const label = translateNow(key);
  return buttons().find(
    (b) => b.textContent?.trim() === label || b.getAttribute("aria-label") === label
  );
};
const switches = () =>
  Array.from(container.querySelectorAll('button[role="switch"]')) as HTMLButtonElement[];

async function showWebhooks() {
  const tab = container.querySelectorAll('[role="tab"]')[1] as HTMLElement;
  await act(async () => {
    tab.dispatchEvent(new MouseEvent("mousedown", { bubbles: true, button: 0 }));
  });
  await settle();
}

describe.each(["en", "ar"] as const)("T-344 Developer settings gating (%s)", (lang) => {
  it("viewer: a refused list shows the load error, not the empty state, and create is disabled", async () => {
    await open("viewer", true, lang);
    expect(container.querySelector('[data-testid="api-keys-load-error"]')).toBeTruthy();
    expect(container.textContent).not.toContain(
      translateNow("pageLabels.noAPIKeysCreatedYetCreateOneToGetStarted")
    );
    expect(byLabel("pageLabels.createKey")!.disabled).toBe(true);

    await showWebhooks();
    expect(container.querySelector('[data-testid="webhooks-load-error"]')).toBeTruthy();
    expect(container.textContent).not.toContain(
      translateNow("developerSettings.noWebhookEndpointsConfiguredAdd")
    );
    expect(byLabel("pageLabels.addEndpoint")!.disabled).toBe(true);
  }, 120_000);

  it("viewer: toggles, revoke, test and delete stay disabled even when rows are listed", async () => {
    await open("viewer", false, lang);
    expect(switches().length).toBe(1);
    expect(switches().every((s) => s.disabled)).toBe(true);
    expect(byLabel("pageLabels.revokeKey")!.disabled).toBe(true);

    await showWebhooks();
    expect(switches().every((s) => s.disabled)).toBe(true);
    expect(byLabel("developerSettings.sendTestEvent")!.disabled).toBe(true);
    expect(byLabel("pageLabels.deleteEndpoint")!.disabled).toBe(true);
    expect(byLabel("pageLabels.addEndpoint")!.disabled).toBe(true);
  }, 120_000);

  it("owner: the write controls are enabled", async () => {
    await open("owner", false, lang);
    expect(byLabel("pageLabels.createKey")!.disabled).toBe(false);
    expect(switches().every((s) => !s.disabled)).toBe(true);
    expect(byLabel("pageLabels.revokeKey")!.disabled).toBe(false);

    await showWebhooks();
    expect(byLabel("pageLabels.addEndpoint")!.disabled).toBe(false);
    expect(switches().every((s) => !s.disabled)).toBe(true);
    expect(byLabel("developerSettings.sendTestEvent")!.disabled).toBe(false);
    expect(byLabel("pageLabels.deleteEndpoint")!.disabled).toBe(false);
  }, 120_000);
});
