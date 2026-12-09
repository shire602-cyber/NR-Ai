// @vitest-environment jsdom
/**
 * T-975: Settings pages must render their PageHeader eyebrow from the `shell.nav.settings`
 * catalog key so Arabic mode renders the localized label and never the English literal or none.
 */
import { act, createElement, type ComponentType, type ReactNode } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { Router } from "wouter";
import { memoryLocation } from "wouter/memory-location";
import shellAr from "../../client/src/locales/ar/shell.json";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { queryClient as appQueryClient } from "../../client/src/lib/queryClient";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({ canAccess: () => true, canWrite: () => true, trial: null }),
}));
vi.mock("@/components/layout/SettingsLayout", () => ({
  SettingsLayout: ({ children }: { children: ReactNode }) => createElement("div", null, children),
}));
vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    companyId: "c-1",
    company: { id: "c-1", name: "Co" },
    companies: [{ id: "c-1", name: "Co" }],
    isLoading: false,
    isPaused: false,
    hasNoCompanies: false,
    companyListState: "ready",
    error: null,
    refetch: vi.fn(),
    retryCompanyList: vi.fn(),
  }),
}));

import BackupRestore from "../../client/src/pages/BackupRestore";
import IntegrationsHub from "../../client/src/pages/IntegrationsHub";
import SecuritySettings from "../../client/src/pages/SecuritySettings";
import TaxRates from "../../client/src/pages/settings/TaxRates";

const expectedEyebrow = shellAr["shell.nav.settings"];

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

let container: HTMLDivElement;
let root: Root | null = null;

beforeAll(async () => {
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  await loadLocale("ar");
  await act(async () => {
    useI18n.getState().setLocale("ar");
  });
});

afterAll(async () => {
  await act(async () => {
    useI18n.getState().setLocale("en");
  });
});

beforeEach(() => {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === "string" ? input : String(input);
      if (url.includes("csrf-token")) return json({ csrfToken: "test-csrf" });
      if (url.includes("/api/auth/security/overview")) {
        return json({
          mfa: {
            enabled: false,
            enrolledAt: null,
            pendingEnrollment: false,
            recoveryCodesRemaining: 0,
          },
          mfaRequiredByCompanies: [],
          emailVerification: {
            verified: true,
            enforced: false,
            graceEndsAt: null,
            restricted: false,
          },
        });
      }
      if (url.includes("/api/auth/sessions")) return json({ sessions: [] });
      if (url.includes("/api/auth/login-history")) return json({ events: [] });
      if (url.includes("/security/policy")) return json({ requireMfa: "none", uncovered: 0 });
      if (url.includes("/audit-log")) return json({ events: [] });
      if (url.includes("/api/integrations/status")) return json({ connectors: [] });
      if (url.includes("/api/integrations/ecommerce")) return json([]);
      if (url.includes("/tax-rates")) return json({ standardRate: 0.05, emirate: null, rows: [] });
      if (url.includes("/backups/schedule")) {
        return json({ frequency: "off", retentionDays: 90, isActive: false, lastRunAt: null });
      }
      if (url.includes("/backups")) return json([]);
      return json({});
    })
  );
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  if (root) {
    act(() => root!.unmount());
    root = null;
  }
  container.remove();
  document.body.innerHTML = "";
  vi.unstubAllGlobals();
});

async function renderPage(Page: ComponentType) {
  const qc = new QueryClient({
    defaultOptions: {
      queries: {
        queryFn: appQueryClient.getDefaultOptions().queries?.queryFn,
        retry: false,
        staleTime: Infinity,
      },
      mutations: { retry: false },
    },
  });
  const { hook } = memoryLocation({ path: "/settings" });
  await act(async () => {
    root!.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(Router, { hook }, createElement(Page))
      )
    );
  });
  for (let i = 0; i < 6; i++) {
    await act(async () => {
      await new Promise((r) => setTimeout(r, 0));
    });
  }
}

const PAGES: ReadonlyArray<[string, ComponentType]> = [
  ["SecuritySettings", SecuritySettings],
  ["IntegrationsHub", IntegrationsHub],
  ["TaxRates", TaxRates],
  ["BackupRestore", BackupRestore],
];

describe("T-975: Settings page eyebrow from catalog", () => {
  it.each(PAGES)(
    "%s renders the Arabic shell.nav.settings eyebrow and not the English literal",
    async (_name, Page) => {
      await renderPage(Page);
      const eyebrow = container.querySelector("header .eyebrow");
      expect(eyebrow).not.toBeNull();
      const text = eyebrow?.textContent?.trim();
      expect(text).toBe(expectedEyebrow);
      expect(text).not.toBe("Settings");
    }
  );
});
