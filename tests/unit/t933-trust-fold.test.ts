// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { MARKETING_BRAND } from "@shared/marketing-brand";
import { LaunchPages } from "../../client/src/components/marketing/phase/LaunchPages";
import PhaseSite from "../../client/src/components/marketing/phase/PhaseSite";
import { SHOW_DATA_RESIDENCY } from "../../client/src/components/marketing/phase/home/flags";
import { bareMarketingRedirect } from "../../client/src/components/marketing/phase/routes";
import { loadLocale, t, useI18n } from "../../client/src/lib/i18n";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  window.matchMedia ??= ((query: string) => ({
    matches: false,
    media: query,
    onchange: null,
    addEventListener: () => {},
    removeEventListener: () => {},
    addListener: () => {},
    removeListener: () => {},
    dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  window.scrollTo = () => {};
  window.history.replaceState(null, "", "/");
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  window.history.replaceState(null, "", "/");
  document.documentElement.removeAttribute("dir");
});

describe("T-933 trust fold and bare /trust redirect", () => {
  it("redirects /trust (with or without trailing slash) to /en/trust", () => {
    expect(bareMarketingRedirect("/trust")).toBe("/en/trust");
    expect(bareMarketingRedirect("/trust/")).toBe("/en/trust");
  });

  it.each(["en", "ar"] as const)(
    "renders operator and contact rows on LaunchPages /trust (%s) without residency while flag is off",
    async (locale) => {
      expect(SHOW_DATA_RESIDENCY).toBe(false);
      await loadLocale(locale);
      await act(async () => {
        useI18n.getState().setLocale(locale);
        container.dir = locale === "ar" ? "rtl" : "ltr";
        root.render(
          createElement(LaunchPages, {
            path: "/trust",
            base: `/${locale}`,
            tr: (copy) => copy[locale === "ar" ? 1 : 0],
            locale,
          })
        );
      });

      const facts = container.querySelector('[data-testid="trust-facts"]');
      expect(facts).not.toBeNull();
      expect(container.textContent).toContain(t[locale]["marketing.trustWhoEyebrow"]);
      expect(container.textContent).toContain(t[locale]["marketing.trustWhoTitle"]);
      expect(container.textContent).toContain(t[locale]["marketing.trustOperatorLabel"]);
      expect(container.textContent).toContain(t[locale]["marketing.trustOperatorBody"]);
      expect(container.textContent).toContain(t[locale]["marketing.trustSupportContact"]);
      expect(container.textContent).toContain(t[locale]["marketing.trustSupportBody"]);
      expect(container.textContent).toContain(t[locale]["marketing.trustPrivacyContact"]);
      expect(container.textContent).toContain(t[locale]["marketing.trustSecurityContact"]);

      const servicesLink = container.querySelector<HTMLAnchorElement>(
        `a[href="/${locale}/services"]`
      );
      expect(servicesLink?.textContent).toBe(t[locale]["marketing.trustOperatorLink"]);

      for (const email of [
        MARKETING_BRAND.supportEmail,
        MARKETING_BRAND.privacyEmail,
        MARKETING_BRAND.securityEmail,
      ]) {
        const mailto = container.querySelector<HTMLAnchorElement>(`a[href="mailto:${email}"]`);
        expect(mailto, `mailto:${email}`).not.toBeNull();
        expect(mailto?.getAttribute("dir")).toBe("ltr");
        expect(mailto?.textContent).toBe(email);
      }

      expect(container.querySelector('[data-testid="trust-data-residency"]')).toBeNull();
      expect(container.textContent).not.toContain(t[locale]["marketing.trustResidencyLabel"]);
    }
  );

  it("renders the folded trust rows inside PhaseSite at /en/trust", async () => {
    await loadLocale("en");
    window.history.replaceState(null, "", "/en/trust");
    await act(async () => {
      useI18n.getState().setLocale("en");
      root.render(createElement(PhaseSite));
    });

    expect(container.querySelector("h1")?.textContent).toBe("Trust and security");
    const facts = container.querySelector('[data-testid="trust-facts"]');
    expect(facts).not.toBeNull();
    expect(facts?.textContent).toContain(t.en["marketing.trustOperatorBody"]);
    expect(facts?.querySelector(`a[href="mailto:${MARKETING_BRAND.supportEmail}"]`)).not.toBeNull();
    expect(facts?.querySelector(`a[href="mailto:${MARKETING_BRAND.privacyEmail}"]`)).not.toBeNull();
    expect(
      facts?.querySelector(`a[href="mailto:${MARKETING_BRAND.securityEmail}"]`)
    ).not.toBeNull();
    expect(container.querySelector('[data-testid="trust-data-residency"]')).toBeNull();
  });
});
