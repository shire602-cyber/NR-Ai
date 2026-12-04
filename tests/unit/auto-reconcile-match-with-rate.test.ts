// @vitest-environment jsdom
/**
 * T-458: a flagged foreign-currency suggestion offers "Match with rate", which opens the
 * single-document match dialog prefilled with the document open amount and booking rate. A
 * normal suggestion has no such action. A successful match refreshes the suggestions.
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadNamespaces, useI18n } from "@/lib/i18n";

const apply = vi.fn();
const scanResult = {
  matches: [
    {
      bankTransactionId: "t-flagged",
      bankAmount: 3857.25,
      matchedType: "invoice",
      matchedId: "i-usd",
      confidence: 95,
      matchReason: "Exact amount match",
      foreignDocument: true,
      requiresRate: true,
      documentCurrency: "USD",
      documentOpenAmount: 1050,
      documentBookingRate: 3.6725,
    },
    {
      bankTransactionId: "t-plain",
      matchedType: "invoice",
      matchedId: "i-aed",
      confidence: 90,
      matchReason: "Exact amount match",
    },
  ],
  autoMatchedCount: 1,
  manualReviewCount: 1,
  totalUnreconciled: 2,
};

vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "", company: null }),
}));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));
vi.mock("@/lib/queryClient", async () => {
  const { QueryClient } = await import("@tanstack/react-query");
  return {
    queryClient: new QueryClient(),
    apiRequest: vi.fn(async (_m: string, url: string, body?: unknown) => {
      if (url.endsWith("/apply")) {
        apply(body);
        return { applied: 1, skipped: 0, errors: [], results: [] };
      }
      return scanResult;
    }),
  };
});

import { MatchSuggestions } from "@/pages/AutoReconcile";

async function render(locale: "en" | "ar") {
  await loadNamespaces(locale, ["reconciliationRules", "toasts", "banking", "common"]);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  await act(async () => useI18n.getState().setLocale(locale));
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: new QueryClient() },
        createElement(MatchSuggestions, { companyId: "c1", scanRequest: 1 })
      )
    );
  });
  await act(async () => {
    await new Promise((r) => setTimeout(r, 20));
  });
  return { container, root };
}

afterEach(() => {
  apply.mockClear();
  useI18n.setState({ locale: "en" });
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("T-458 Match with rate on flagged suggestions", () => {
  it("shows the action only on the flagged row", async () => {
    const { container, root } = await render("en");
    const btn = container.querySelector('[data-testid="button-match-rate-t-flagged"]');
    expect(btn?.textContent).toBe("Match with rate");
    expect(container.querySelector('[data-testid="button-match-rate-t-plain"]')).toBeNull();
    await act(async () => root.unmount());
  });

  it("opens the dialog with the open amount and booking rate prefilled", async () => {
    const { container, root } = await render("en");
    await act(async () => {
      container
        .querySelector<HTMLButtonElement>('[data-testid="button-match-rate-t-flagged"]')!
        .click();
    });
    const amount = document.querySelector<HTMLInputElement>('[data-testid="input-foreign-amount"]');
    const rate = document.querySelector<HTMLInputElement>('[data-testid="input-foreign-rate"]');
    expect(amount?.value).toBe("1050.00");
    expect(rate?.value).toBe("3.6725");
    await act(async () => root.unmount());
  });

  it("labels the action in Arabic", async () => {
    const { container, root } = await render("ar");
    const btn = container.querySelector('[data-testid="button-match-rate-t-flagged"]')!;
    expect(btn.textContent).toMatch(/[؀-ۿ]/);
    await act(async () => root.unmount());
  });
});
