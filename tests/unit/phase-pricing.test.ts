// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  FeatureMatrix,
  PricingPage,
} from "../../client/src/components/marketing/phase/pages/PricingPage";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { PAID_PLAN_IDS, planPrice } from "@shared/plans";

// Prices come from shared/plans.ts only; the UI groups thousands with a comma in both locales.
const expected = (cycle: "monthly" | "yearly") =>
  PAID_PLAN_IDS.map((id) => planPrice(id, cycle).toLocaleString("en-US"));

vi.mock("../../client/src/components/marketing/phase/home/Faq", () => ({ Faq: () => null }));
vi.mock("../../client/src/components/marketing/phase/home/SwitchStrip", () => ({
  SwitchStrip: () => null,
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  document.documentElement.removeAttribute("dir");
});

describe.each(["en", "ar"] as const)("active pricing page (%s)", (locale) => {
  it("keeps matrix and card prices in sync when changing the billing cycle", async () => {
    await loadLocale(locale);
    await act(async () => {
      useI18n.getState().setLocale(locale);
      container.dir = locale === "ar" ? "rtl" : "ltr";
      root.render(
        createElement(PricingPage, {
          base: `/${locale}`,
          locale,
          tr: (copy) => copy[locale === "ar" ? 1 : 0],
        })
      );
    });

    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-plan-matrix"]')!.click()
    );
    const matrix = container.querySelector<HTMLTableElement>('[data-testid="plan-matrix"]')!;
    const amounts = (prices: readonly string[], period: string) => {
      for (const [index, plan] of ["starter", "professional", "enterprise"].entries()) {
        const cardPrice = container.querySelector(
          `[data-testid="card-plan-${plan}"] .mk-tier__price strong`
        );
        expect(cardPrice?.textContent).toBe(prices[index]);
        const columnPrice = matrix.querySelector(`[data-plan="${plan}"] small`)?.textContent;
        expect(columnPrice).toContain(prices[index]);
        expect(columnPrice).toContain(period);
      }
    };
    const month = locale === "ar" ? "شهريًا" : "a month";
    const year = locale === "ar" ? "في السنة" : "a year";
    await vi.waitFor(() => amounts(expected("monthly"), month));
    const monthly = container.querySelector<HTMLButtonElement>(
      '[data-testid="billing-cycle-monthly"]'
    )!;
    const yearly = container.querySelector<HTMLButtonElement>(
      '[data-testid="billing-cycle-yearly"]'
    )!;

    await act(async () => {
      monthly.focus();
      monthly.dispatchEvent(
        new KeyboardEvent("keydown", {
          key: locale === "ar" ? "ArrowLeft" : "ArrowRight",
          bubbles: true,
        })
      );
    });
    expect(yearly.getAttribute("aria-checked")).toBe("true");
    amounts(expected("yearly"), year);

    await act(async () => monthly.click());
    expect(monthly.getAttribute("aria-checked")).toBe("true");
    amounts(expected("monthly"), month);

    const scrollRegion = matrix.closest<HTMLElement>('[role="region"]')!;
    expect(scrollRegion.tabIndex).toBe(0);
    scrollRegion.focus();
    expect(document.activeElement).toBe(scrollRegion);
  });

  it("defaults a standalone matrix to monthly pricing", async () => {
    await loadLocale(locale);
    await act(async () => root.render(createElement(FeatureMatrix, { locale })));
    await act(async () =>
      container.querySelector<HTMLButtonElement>('[data-testid="toggle-plan-matrix"]')!.click()
    );
    const starter = container.querySelector('[data-plan="starter"] small')?.textContent;
    expect(starter).toContain(expected("monthly")[0]);
    expect(starter).toContain(locale === "ar" ? "شهريًا" : "a month");
  });
});
