// @vitest-environment jsdom
/**
 * T-429: a flagged foreign-currency suggestion is never "confident" (not counted, not in
 * "Accept confident"), its own Accept is disabled, and it says which document amount to match
 * from the match dialog. A normal 90% suggestion beside it stays acceptable.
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

describe("T-429 flagged foreign-document suggestions on the Suggestions tab", () => {
  it("excludes the flagged row from the confident count and from Accept confident", async () => {
    const { container, root } = await render("en");
    const all = container.querySelector<HTMLButtonElement>(
      '[data-testid="button-accept-confident"]'
    )!;
    expect(all.textContent).toContain("(1)");
    expect(container.textContent).toContain("2 suggestions");
    expect(container.textContent).toContain("1 confident");

    await act(async () => {
      all.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(apply).toHaveBeenCalledTimes(1);
    expect(apply.mock.calls[0][0].matches.map((m: { matchedId: string }) => m.matchedId)).toEqual([
      "i-aed",
    ]);
    await act(async () => root.unmount());
  });

  it("disables Accept on the flagged row and shows the document amount hint", async () => {
    const { container, root } = await render("en");
    const flagged = container.querySelector<HTMLButtonElement>(
      '[data-testid="button-accept-t-flagged"]'
    )!;
    const plain = container.querySelector<HTMLButtonElement>(
      '[data-testid="button-accept-t-plain"]'
    )!;
    expect(flagged.disabled).toBe(true);
    expect(plain.disabled).toBe(false);
    const hint = container.querySelector('[data-testid="foreign-hint-t-flagged"]')!;
    expect(hint.textContent).toContain("USD 1,050.00");
    expect(container.querySelector('[data-testid="foreign-hint-t-plain"]')).toBeNull();

    await act(async () => {
      flagged.click();
      await new Promise((r) => setTimeout(r, 20));
    });
    expect(apply).not.toHaveBeenCalled();
    await act(async () => root.unmount());
  });

  it("shows the hint in Arabic without untranslated English", async () => {
    const { container, root } = await render("ar");
    const hint = container.querySelector('[data-testid="foreign-hint-t-flagged"]')!;
    expect(hint.textContent).toMatch(/[؀-ۿ]/);
    expect(hint.textContent).not.toContain("banking.suggest");
    await act(async () => root.unmount());
  });
});
