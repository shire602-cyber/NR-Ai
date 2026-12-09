// @vitest-environment jsdom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    companyId: "c1",
    company: { id: "c1", baseCurrency: "AED" },
    companies: [],
    isLoading: false,
  }),
}));
import { loadNamespaces, useI18n } from "../../client/src/lib/i18n";
import ExchangeRates from "../../client/src/pages/ExchangeRates";

const BASE = "/api/companies/c1";
const RATES = `${BASE}/exchange-rates`;
const FX = `${BASE}/reports/fx-gains-losses`;

const settle = () =>
  act(async () => {
    await new Promise((r) => setTimeout(r, 0));
  });

async function renderPage(locale: "en" | "ar", test: (node: HTMLDivElement) => Promise<void>) {
  await loadNamespaces(locale, ["common", "components", "pages", "exchangeRates", "reportCenter"]);
  const prior = useI18n.getState().locale;
  const env = globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean };
  const priorEnv = env.IS_REACT_ACT_ENVIRONMENT;
  env.IS_REACT_ACT_ENVIRONMENT = true;
  vi.stubGlobal("fetch", (input: RequestInfo | URL) => {
    const href = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    const path = new URL(href, "http://localhost").pathname;
    if (path === RATES) return Promise.resolve(Response.json([]));
    if (path === FX) {
      return Promise.resolve(
        Response.json({
          asOf: "2026-11-24",
          baseCurrency: "AED",
          receivables: [],
          payables: [],
          totalUnrealizedGain: 0,
          totalUnrealizedLoss: 0,
          netUnrealizedGainLoss: 0,
          warnings: [],
        })
      );
    }
    return Promise.reject(new Error(`Unexpected fetch ${path}`));
  });
  const client = new QueryClient({
    defaultOptions: {
      queries: {
        retry: false,
        queryFn: async ({ queryKey }) =>
          queryKey.join("/").endsWith("/fx-revaluations") ? [] : null,
      },
    },
  });
  const node = document.createElement("div");
  document.body.appendChild(node);
  const root = createRoot(node);
  try {
    await act(async () => {
      useI18n.getState().setLocale(locale);
    });
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client, children: createElement(ExchangeRates) })
      );
    });
    await vi.waitFor(async () => {
      await settle();
      expect(node.querySelector(".animate-pulse")).toBeNull();
    });
    await test(node);
  } finally {
    vi.unstubAllGlobals();
    await act(async () => root.unmount());
    node.remove();
    client.clear();
    await act(async () => {
      useI18n.getState().setLocale(prior);
    });
    env.IS_REACT_ACT_ENVIRONMENT = priorEnv;
  }
}

describe("Exchange rates: FX gains/losses basis caption", () => {
  // The FX card sits on the revaluation tab, which the page opens from ?tab=revaluation.
  beforeEach(() => window.history.replaceState(null, "", "/exchange-rates?tab=revaluation"));
  afterEach(() => window.history.replaceState(null, "", "/"));
  for (const locale of ["en", "ar"] as const) {
    it(`shows the snapshot/proxy basis caption in the FX card (${locale})`, async () => {
      await renderPage(locale, async (node) => {
        const caption = node.querySelector('[data-testid="report-basis-caption"]');
        expect(caption).not.toBeNull();
        expect(caption?.getAttribute("data-report-id")).toBe("fx-gains-losses");
        const text = caption?.textContent ?? "";
        expect(text.trim().length).toBeGreaterThan(0);
        // a missing catalog key would render the raw key
        expect(text).not.toContain("reportCenter.");
        if (locale === "en") expect(text).toMatch(/^Basis:/);
        else expect(text).toMatch(/[؀-ۿ]/);
        // the caption sits inside the FX gains/losses card
        expect(node.querySelectorAll('[data-testid="report-basis-caption"]')).toHaveLength(1);
      });
    });
  }
});
