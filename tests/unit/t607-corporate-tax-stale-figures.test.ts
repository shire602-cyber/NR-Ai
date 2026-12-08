// @vitest-environment jsdom
// T-607: when the deduction changes after a calculation the shown figures are out of date until the
// server answers: the screen says so and Save as Draft is disabled. The refetch is silent (no
// toast); a later explicit Calculate click always toasts. Renders the real screen, stubbed API.
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const toast = vi.fn();
vi.mock("@/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({
    company: { fiscalYearStartMonth: 1 },
    companyId: "c1",
    isLoading: false,
  }),
}));
vi.mock("@/hooks/useCompanyPermission", () => ({
  useCompanyPermission: () => ({ gate: () => ({}), gateApproval: () => ({}) }),
}));
vi.mock("@/components/firm/AskNajmaButton", () => ({ AskNajmaButton: () => null }));
vi.mock("@/pages/corporateTax/CtYearEndPanel", () => ({ CtYearEndPanel: () => null }));
vi.mock("@/hooks/use-toast", () => ({ useToast: () => ({ toast }) }));

import CorporateTax from "../../client/src/pages/CorporateTax";
import { loadLocale, translateNow, useI18n } from "../../client/src/lib/i18n";
import { queryClient } from "../../client/src/lib/queryClient";

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { "content-type": "application/json" },
  });

const CALC = {
  periodStart: "2026-01-01",
  periodEnd: "2026-12-31",
  totalRevenue: 500000,
  totalExpenses: 100000,
  grossProfit: 400000,
  totalDeductions: 0,
  taxableIncome: 400000,
  exemptionThreshold: 375000,
  taxableAmount: 25000,
  taxRate: 0.09,
  taxPayable: 2250,
  journalEntriesProcessed: 12,
};

let root: Root;
let container: HTMLElement;
let calcRequests = 0;

const flush = () => act(async () => void (await new Promise((r) => setTimeout(r, 20))));
const stale = () => container.querySelector('[data-testid="ct-figures-stale"]');

describe("T-607 corporate tax out-of-date figures", () => {
  beforeEach(async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    useI18n.setState({ locale: "en" });
    await loadLocale("en");
    queryClient.clear();
    toast.mockClear();
    calcRequests = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url.includes("/api/csrf-token")) return Promise.resolve(json({ csrfToken: "t" }));
        if (url.includes("/corporate-tax/calculate")) {
          calcRequests++;
          return Promise.resolve(json(CALC));
        }
        if (url.endsWith("/corporate-tax/returns")) return Promise.resolve(json([]));
        if (url.endsWith("/related-parties")) return Promise.resolve(json([]));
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
  });

  it("marks figures out of date while a deduction refetch is pending, silently", async () => {
    await act(async () => {
      root.render(
        createElement(QueryClientProvider, { client: queryClient }, createElement(CorporateTax))
      );
    });
    await flush();
    const label = translateNow("hr.calculate");
    const calcButton = () =>
      [...container.querySelectorAll("button")].find((b) => b.textContent?.trim() === label)!;
    await act(async () => calcButton().click());
    await vi.waitFor(() => expect(container.querySelector('input[step="100"]')).not.toBeNull());
    await flush();
    expect(stale()).toBeNull();
    expect(toast).toHaveBeenCalledTimes(1);

    const input = container.querySelector('input[step="100"]') as HTMLInputElement;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "500");
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(stale()?.textContent).toBe(translateNow("corporateTaxScreen.figuresOutOfDate"));
    const save = [...container.querySelectorAll("button")].find(
      (b) => b.textContent?.trim() === translateNow("corporateTaxScreen.saveAsDraft")
    ) as HTMLButtonElement;
    expect(save.disabled).toBe(true);

    await vi.waitFor(() => expect(calcRequests).toBe(2), { timeout: 3000 });
    await vi.waitFor(() => expect(stale()).toBeNull(), { timeout: 3000 });
    expect(toast).toHaveBeenCalledTimes(1); // the deduction refetch did not toast

    await act(async () => calcButton().click());
    await vi.waitFor(() => expect(toast).toHaveBeenCalledTimes(2), { timeout: 3000 });
  });

  it("has Arabic copy for the marker", async () => {
    await loadLocale("ar");
    useI18n.setState({ locale: "ar" });
    const text = translateNow("corporateTaxScreen.figuresOutOfDate");
    expect(text).not.toBe("corporateTaxScreen.figuresOutOfDate");
    expect(text).toMatch(/[؀-ۿ]/);
  });
});
