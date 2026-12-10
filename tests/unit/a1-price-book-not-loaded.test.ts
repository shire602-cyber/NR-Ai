// @vitest-environment jsdom
/**
 * A1 review: plan prices are fetched over the API, and the price fetch races the app chunks. A
 * price read at import time threw PRICE_BOOK_NOT_LOADED and blanked the homepage. With an EMPTY
 * price book every public/marketing module must import, every price surface must render an explicit
 * "prices unavailable" state (never a zero or default price), the fetch must time out, and a late
 * load must re-render the surface with the real price.
 */
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { clearPriceBook, setPriceBook, tryPriceBook } from "../../shared/plan-prices";
import { defaultPriceBook } from "../../shared/plan-price-defaults";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const MODULES = [
  "../../client/src/components/marketing/phase/home/comparison",
  "../../client/src/components/marketing/phase/home/SwitchStrip",
  "../../client/src/components/marketing/phase/home/Hero",
  "../../client/src/components/marketing/phase/home/SavingsCalculator",
  "../../client/src/components/marketing/phase/home/PricingSection",
  "../../client/src/components/marketing/phase/pages/ComparisonTable",
  "../../client/src/components/marketing/phase/pages/PricingPage",
  "../../client/src/components/marketing/phase/content",
  "../../client/src/components/marketing/phase/route-content",
  "../../client/src/components/marketing/plans",
  "../../client/src/components/marketing/PlanCard",
  "../../client/src/components/billing/PlanChoiceList",
  "../../client/src/components/auth/SignupPlanStep",
];

describe("price book not loaded", () => {
  let container: HTMLDivElement;
  let root: Root;

  beforeEach(async () => {
    clearPriceBook();
    vi.resetModules();
    container = document.createElement("div");
    document.body.appendChild(container);
    root = createRoot(container);
    const { loadLocale } = await import("../../client/src/lib/i18n");
    await Promise.all([loadLocale("en"), loadLocale("ar")]);
  });
  afterEach(() => {
    act(() => root.unmount());
    container.remove();
    setPriceBook(defaultPriceBook()); // tests/setup.ts primes it for everything else
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("imports every public price module with no price book without throwing", async () => {
    expect(tryPriceBook()).toBeNull();
    for (const path of MODULES) {
      await expect(import(/* @vite-ignore */ path), path).resolves.toBeTruthy();
    }
  }, 120_000);

  it("builds the comparison rows with an unavailable cell instead of a price", async () => {
    const { comparisonRows } =
      await import("../../client/src/components/marketing/phase/home/comparison");
    const rows = comparisonRows();
    expect(rows.find((r) => r.id === "entry")!.cells.muhasib).toEqual({
      key: "hxCmpPriceUnavailable",
    });
    expect(rows.find((r) => r.id === "top")!.cells.muhasib.vars).toBeUndefined();
  });

  it("uses price-free page copy when there is no price", async () => {
    const { homeLead, pricingTitle } =
      await import("../../client/src/components/marketing/phase/route-content");
    for (const text of [...homeLead(), ...pricingTitle()]) {
      expect(text).not.toMatch(/[{]price[}]|AED|درهم/);
    }
  });

  it("renders pending, then unavailable after failure (en/ar), then the price", async () => {
    vi.useFakeTimers();
    vi.stubGlobal(
      "fetch",
      vi.fn(() => Promise.reject(new Error("offline")))
    );
    const { PlanCard } = await import("../../client/src/components/marketing/PlanCard");
    const { PLANS } = await import("../../client/src/components/marketing/plans");
    const { useI18n } = await import("../../client/src/lib/i18n");
    const { applyCatalogPrices } = await import("../../client/src/lib/priceBook");
    const starter = PLANS.find((p) => p.id === "starter")!;

    await act(async () => {
      root.render(createElement(PlanCard, { plan: starter, cycle: "monthly" }));
    });
    expect(container.querySelector("[data-testid=prices-loading]")).not.toBeNull();
    expect(container.querySelector("[data-testid=prices-unavailable]")).toBeNull();
    expect(container.textContent).not.toMatch(/\d/);

    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
    });

    for (const [locale, copy] of [
      ["en", "Prices are temporarily unavailable"],
      ["ar", "الأسعار غير متاحة مؤقتًا"],
    ] as const) {
      await act(async () => useI18n.getState().setLocale(locale));
      await act(async () => {
        root.render(createElement(PlanCard, { plan: starter, cycle: "monthly" }));
      });
      expect(container.querySelector("[data-testid=prices-loading]")).toBeNull();
      const note = container.querySelector("[data-testid=prices-unavailable]");
      expect(note?.textContent).toContain(copy);
      expect(container.textContent).not.toMatch(/\d/); // no zero, no default price
    }

    // A late load (the fetch finishing after first render) replaces the state with the real price.
    const d = defaultPriceBook();
    await act(async () => {
      applyCatalogPrices({
        plans: [
          { id: "starter", pricing: d.starter },
          { id: "professional", pricing: d.professional },
          { id: "enterprise", pricing: d.enterprise },
          { id: "managed", pricing: { monthly: d.managedFromMonthly, yearly: null } },
          { id: "einvoice", pricing: { monthly: null, yearly: d.einvoiceYearly } },
        ],
      });
    });
    expect(container.querySelector("[data-testid=prices-loading]")).toBeNull();
    expect(container.querySelector("[data-testid=prices-unavailable]")).toBeNull();
    expect(container.textContent).toMatch(/55|٥٥/);
  });

  it("renders the comparison table, savings calculator, plan matrix and hero without throwing", async () => {
    const { ComparisonTable } =
      await import("../../client/src/components/marketing/phase/pages/ComparisonTable");
    const { SavingsCalculator } =
      await import("../../client/src/components/marketing/phase/home/SavingsCalculator");
    const { FeatureMatrix } =
      await import("../../client/src/components/marketing/phase/pages/PricingPage");
    const { Hero } = await import("../../client/src/components/marketing/phase/home/Hero");
    for (const el of [
      createElement(ComparisonTable, { base: "/en", locale: "en" }),
      createElement(SavingsCalculator, { base: "/en", locale: "en" } as never),
      createElement(FeatureMatrix, { locale: "en" }),
      createElement(Hero, { base: "/en", locale: "en" } as never),
    ]) {
      await act(async () => {
        root.render(el);
      });
      expect(container.innerHTML.length).toBeGreaterThan(0);
    }
  });

  it("aborts a hung price request instead of waiting for it", async () => {
    vi.useFakeTimers();
    const signals: AbortSignal[] = [];
    vi.stubGlobal(
      "fetch",
      vi.fn((_url: string, init?: RequestInit) => {
        signals.push(init!.signal as AbortSignal);
        return new Promise((_resolve, reject) => {
          init!.signal!.addEventListener("abort", () => reject(new Error("aborted")));
        });
      })
    );
    const { loadPriceBook, PRICE_FETCH_TIMEOUT_MS } =
      await import("../../client/src/lib/priceBook");
    const done = loadPriceBook();
    await vi.advanceTimersByTimeAsync(PRICE_FETCH_TIMEOUT_MS + 1);
    expect(signals[0].aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(60_000);
    await expect(done).resolves.toBe(false);
    expect(tryPriceBook()).toBeNull();
  });
});
