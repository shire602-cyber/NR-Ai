// @vitest-environment jsdom
// T-406: a company whose base currency is not AED gets a notice and no calculate/create actions on
// the Corporate tax page, in both languages. Renders the real screen with a stubbed API.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({ baseCurrency: "USD" }));
vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    company: { fiscalYearStartMonth: 1, baseCurrency: state.baseCurrency },
    companyId: "c1",
    isLoading: false,
  }),
}));
vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ gate: () => ({}), gateApproval: () => ({}) }),
}));
vi.mock("@/components/firm/AskNajmaButton", () => ({ AskNajmaButton: () => null }));
vi.mock("@/pages/corporateTax/CtYearEndPanel", () => ({ CtYearEndPanel: () => null }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast: vi.fn() }) }));

import CorporateTax from "../../client/src/pages/CorporateTax";
import { isCtNotAedError, isNonAedBase } from "../../client/src/lib/ct-non-aed";
import { loadLocale, translateNow, useI18n } from "../../client/src/lib/i18n";
import { ApiError, queryClient } from "../../client/src/lib/queryClient";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

describe("T-406 helpers", () => {
  it("isNonAedBase is true only for a known non-AED base currency", () => {
    expect(isNonAedBase({ baseCurrency: "USD" })).toBe(true);
    expect(isNonAedBase({ baseCurrency: " aed " })).toBe(false);
    expect(isNonAedBase({ baseCurrency: "" })).toBe(false);
    expect(isNonAedBase(null)).toBe(false);
  });
  it("isCtNotAedError matches the server refusal code", () => {
    expect(
      isCtNotAedError(new ApiError("x", 409, { code: "CT_FUNCTIONAL_CURRENCY_NOT_AED" }))
    ).toBe(true);
    expect(isCtNotAedError(new ApiError("x", 409, { code: "OTHER" }))).toBe(false);
    expect(isCtNotAedError(new Error("x"))).toBe(false);
  });
});

let root: Root;
let container: HTMLElement;

describe.each(["en", "ar"] as const)("corporate tax non-AED notice (%s)", (locale) => {
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useI18n.setState({ locale });
    await loadLocale(locale);
    queryClient.clear();
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/csrf-token")) return Promise.resolve(json({ csrfToken: "t" }));
        if (url.endsWith("/related-parties")) return Promise.resolve(json([]));
        if (url.endsWith("/corporate-tax/returns")) return Promise.resolve(json([]));
        return Promise.resolve(json({}));
      })
    );
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
  });

  afterEach(async () => {
    await act(async () => root.unmount());
    container.remove();
    queryClient.clear();
    vi.unstubAllGlobals();
    state.baseCurrency = "USD";
  });

  async function render() {
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(CorporateTax))
      );
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
  }

  it("shows the notice and disables the calculator for a USD base", async () => {
    await render();
    const notice = container.querySelector('[data-testid="ct-non-aed-notice"]');
    expect(notice).not.toBeNull();
    const title = translateNow("corporateTax.nonAedBaseTitle");
    expect(title).not.toBe("corporateTax.nonAedBaseTitle");
    expect(notice!.textContent).toContain(title);
    if (locale === "ar") {
      expect(translateNow("corporateTax.nonAedBaseBody")).toContain("العملة الأساسية");
    }
    const calc = container.querySelector("button[disabled]");
    expect(calc).not.toBeNull();
  });

  it("shows no notice for an AED base", async () => {
    state.baseCurrency = "AED";
    await render();
    expect(container.querySelector('[data-testid="ct-non-aed-notice"]')).toBeNull();
  });
});
