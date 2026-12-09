// @vitest-environment jsdom
import { act, createElement, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import enMarketingBase from "../../client/src/locales/en/marketing.json";
import enMarketingHome from "../../client/src/locales/en/marketingHome.json";
import enMarketingMeta from "../../client/src/locales/en/marketingMeta.json";

const catalog = { ...enMarketingBase, ...enMarketingHome, ...enMarketingMeta } as Record<
  string,
  string
>;

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;
const originalUrl = window.location.href;

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  window.localStorage.clear();
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.history.replaceState(null, "", originalUrl);
});

async function render(locale: "en" | "ar", path: string, element: () => Promise<ReactElement>) {
  const { useI18n, loadNamespace } = await import("../../client/src/lib/i18n");
  await loadNamespace(locale, "marketing");
  await loadNamespace(locale, "marketingHome");
  act(() => useI18n.getState().setLocale(locale));
  window.history.replaceState(null, "", `/${locale}${path}`);
  await act(async () => root.render(await element()));
  for (
    let i = 0;
    i < 60 && !container.querySelector('[data-testid="card-plan-enterprise"]') && needsPlans(path);
    i++
  ) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  }
}

const needsPlans = (path: string) => path === "" || path === "/pricing";

const sectionProps = (locale: "en" | "ar") => ({
  base: `/${locale}`,
  locale,
  tr: ([en, ar]: readonly [string, string]) => (locale === "ar" ? ar : en),
});

// Behaviour test: renders the real components in jsdom; it does not read source text.
describe("T-934 pricing page declutter", () => {
  it("the pricing page has no Compare plans link", async () => {
    const { PricingPage } =
      await import("../../client/src/components/marketing/phase/pages/PricingPage");
    await render("en", "/pricing", async () => createElement(PricingPage, sectionProps("en")));
    expect(container.querySelector('[data-testid="link-price-full"]')).toBeNull();
    expect(container.querySelector('[data-testid="link-price-compare"]')).not.toBeNull();
  });

  it("the homepage pricing section keeps the Compare plans link", async () => {
    const { PricingSection } =
      await import("../../client/src/components/marketing/phase/home/PricingSection");
    await render("en", "", async () => createElement(PricingSection, sectionProps("en")));
    const link = container.querySelector('[data-testid="link-price-full"]');
    expect(link).not.toBeNull();
    expect(link?.getAttribute("href")).toBe("/en/pricing");
  });

  it("the pricing page FAQ has 5 billing and trial items in order", async () => {
    const { PricingPage } =
      await import("../../client/src/components/marketing/phase/pages/PricingPage");
    await render("en", "/pricing", async () => createElement(PricingPage, sectionProps("en")));
    const ids = [...container.querySelectorAll<HTMLDetailsElement>("section#faq details")].map(
      (item) => item.dataset.faq
    );
    expect(ids).toHaveLength(5);
    expect(ids).toEqual(["card", "trial-end", "billing", "change", "cancel"]);
  });

  it("the homepage FAQ count is unchanged", async () => {
    const { Faq } = await import("../../client/src/components/marketing/phase/home/Faq");
    await render("en", "/faq", async () => createElement(Faq, sectionProps("en")));
    const items = [...container.querySelectorAll("details")];
    expect(items).toHaveLength(11);
    const ids = items.map((item) => item.dataset.faq);
    expect(ids).toContain("bank");
    expect(ids).not.toContain("billing");
    expect(ids).not.toContain("change");
  });

  it("the trial terms are one sentence on the pricing page", async () => {
    const { PricingPage } =
      await import("../../client/src/components/marketing/phase/pages/PricingPage");
    await render("en", "/pricing", async () => createElement(PricingPage, sectionProps("en")));
    const text = container.querySelector('[data-testid="price-readonly"]')?.textContent ?? "";
    expect(text).toBe(catalog["marketing.hxPriceReadOnly"]);
    expect(text.split(/(?<=[.!?])\s+/).length).toBe(1);
  });
});
