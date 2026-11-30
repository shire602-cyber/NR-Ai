// @vitest-environment jsdom
/**
 * D1: public site (landing, pricing, auth, legal) on the shared marketing shell.
 * Behaviour tests: render the real pages in jsdom and check what a visitor gets:
 * per-route SEO meta, a complete Arabic rendering, honest VAT copy, consistent
 * sample figures, one header and footer on every public page, and a light-only public site that
 * leaves the saved app theme alone.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { BANK_RECONCILIATION_COPY } from "../../shared/bank-reconciliation-copy";
import { isEnglishLine } from "../e2e/lib/latin-text.mjs";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(async () => {
  window.localStorage.clear();
  document.documentElement.classList.remove("dark");
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
  await setLocale("en");
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

async function setLocale(locale: "en" | "ar") {
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale(locale));
}

const PAGES = {
  HelpCenter: () => import("../../client/src/pages/HelpCenter"),
  TrustSecurity: () => import("../../client/src/pages/TrustSecurity"),
  MigrationGuides: () => import("../../client/src/pages/MigrationGuides"),
  DemoWorkspace: () => import("../../client/src/pages/DemoWorkspace"),
  Services: () => import("../../client/src/pages/Services"),
  MuhasibLanding: () => import("../../client/src/pages/MuhasibLanding"),
  Pricing: () => import("../../client/src/pages/Pricing"),
  ForgotPassword: () => import("../../client/src/pages/ForgotPassword"),
  PrivacyPolicy: () => import("../../client/src/pages/PrivacyPolicy"),
};

async function render(page: keyof typeof PAGES) {
  const mod = await PAGES[page]();
  await act(async () => root.render(createElement(mod.default)));
}

/** Visible text, skipping user/sample data (translate="no") and explicitly non-Arabic islands. */
function arabicModeEnglishLines(): string[] {
  const out: string[] = [];
  const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const el = node.parentElement;
    if (!el || el.closest('[translate="no"], [aria-hidden="true"], .sr-only')) continue;
    const lang = el.closest("[lang]")?.getAttribute("lang");
    if (lang && !lang.startsWith("ar")) continue;
    const value = (node.textContent ?? "").replace(/\s+/g, " ").trim();
    if (value && isEnglishLine(value)) out.push(value);
  }
  return out;
}

const UNSUPPORTED_CLAIMS = [
  /FTA[-\s]?(accredited|compliant|registered|approved)/i,
  /submits? (your|the) (VAT )?return(s)? (to|with) the FTA automatically/i,
  /(?:connect to|sync from) (?:a |your )?(?:live )?bank\s+feeds?/i,
  /money-back/i,
  /UAE-hosted/i,
  // "Most popular" is a plan-card highlight the owner asked for (X6b); it states no user count.
  /trusted by/i,
  /SOC 2 (Type II )?(certified|compliant)/i,
];

it.each([
  ["en", "ltr"],
  ["ar", "rtl"],
] as const)(
  "opens CSV import from the legacy banking URL in %s",
  async (locale, direction) => {
    const originalUrl = window.location.href;
    const { queryClient } = await import("../../client/src/lib/queryClient");
    try {
      window.history.replaceState(null, "", "/bank-feeds");
      await setLocale(locale);
      queryClient.setQueryData(["/api/auth/me"], {
        id: "owner",
        userType: "customer",
      });
      const companies = [{ id: "company", name: "Test Company", onboardingCompleted: true }];
      queryClient.setQueryData(["/api/companies"], companies);
      queryClient.setQueryData(["/api/companies", "company", "billing", "subscription"], {
        trialLocked: false,
      });
      vi.stubGlobal(
        "fetch",
        vi.fn(async (input: RequestInfo | URL) =>
          Response.json(String(input).endsWith("/api/companies") ? companies : [])
        )
      );
      vi.stubGlobal(
        "ResizeObserver",
        class {
          observe() {}
          unobserve() {}
          disconnect() {}
        }
      );
      vi.stubGlobal(
        "matchMedia",
        vi.fn(() => ({
          matches: false,
          addEventListener() {},
          removeEventListener() {},
        }))
      );

      const [{ default: App }] = await Promise.all([
        import("../../client/src/App"),
        import("../../client/src/pages/BankReconciliation"),
      ]);
      await act(async () => root.render(createElement(App)));
      await vi.waitFor(
        async () => {
          await act(async () => {});
          expect(window.location.pathname + window.location.search).toBe(
            "/bank-reconciliation?import=1"
          );
          expect(document.documentElement.dir).toBe(direction);
          const dialog = document.querySelector('[role="dialog"]');
          expect(dialog).not.toBeNull();
          expect(dialog?.textContent).toContain(BANK_RECONCILIATION_COPY[locale]);
        },
        { timeout: 4000 }
      );
    } finally {
      act(() => root.render(null));
      queryClient.clear();
      vi.unstubAllGlobals();
      window.history.replaceState(null, "", originalUrl);
    }
  },
  15000
);

describe("D1 public site", () => {
  it("[D1] the landing page leads with an honest value proposition and sets its SEO meta", async () => {
    const { default: PhaseSite } =
      await import("../../client/src/components/marketing/phase/PhaseSite");
    await act(async () => root.render(createElement(PhaseSite)));
    const h1 = container.querySelector("h1");
    expect(h1?.textContent).toBe("From daily receipts to reviewed books.");
    expect(document.title).toContain(h1?.textContent);
    expect(
      document.head.querySelector('meta[name="description"]')?.getAttribute("content")
    ).toContain("Capture receipts with AI, reconcile imported bank statements");
    // Primary CTAs keep their routes.
    const register = container.querySelector('[data-testid="button-hero-start"]');
    expect(register?.getAttribute("href")).toBe("/register?step=account");
    expect(container.querySelector('[data-testid="button-hero-demo"]')?.getAttribute("href")).toBe(
      "/en/book-demo"
    );
    expect(container.textContent).toContain("then submit it in EmaraTax.");
    // Every homepage section is present, under its own stable anchor.
    for (const id of [
      "announcement",
      "hero",
      "e-invoicing-deadlines",
      "tour",
      "savings",
      "switch",
      "features",
      "firms",
      "trust",
      "migration",
      "pricing",
      "faq",
      "final-cta",
    ]) {
      expect(
        container.querySelector(`section#${id}[data-testid="section-${id}"]`),
        id
      ).not.toBeNull();
    }
    // The competitor comparison lives on the /compare pages, not on the homepage.
    expect(container.querySelector('[data-testid="section-compare"]')).toBeNull();
    // No provider is named; the e-invoicing answer says it is built in and included.
    expect(container.textContent).not.toMatch(/A-?Cube|Complyance/i);
    expect(container.textContent).toContain("accredited service provider, built into");
    expect(container.textContent).toContain("Upload a CSV exported from your bank");
    for (const claim of UNSUPPORTED_CLAIMS) {
      expect(container.textContent ?? "", String(claim)).not.toMatch(claim);
    }
  });

  it("[D1] the VAT preview adds up: box 14 = output VAT less recoverable input VAT", async () => {
    await render("MuhasibLanding");
    const rows = [...container.querySelectorAll("tr")];
    const box = (id: string) =>
      rows.find((r) => r.querySelector(".mk-boxid")?.textContent === id)?.textContent ?? "";
    expect(box("1b")).toContain("17,000.00");
    expect(box("9")).toContain("5,900.00");
    expect(box("14")).toContain("11,100.00");
  });

  it("[D1] the landing page renders fully in Arabic (no stray English copy)", async () => {
    const { default: PhaseRoot } =
      await import("../../client/src/components/marketing/phase/PhaseRoot");
    const previousUrl = window.location.href;
    window.history.replaceState(null, "", "/ar");
    try {
      await act(async () => root.render(createElement(PhaseRoot)));
      const title = "من الإيصالات اليومية إلى دفاتر مُراجعة.";
      expect(container.querySelector("h1")?.textContent).toBe(title);
      expect(document.title).toContain(title);
      expect(container.querySelector('.phase-site[lang="ar"][dir="rtl"]')).not.toBeNull();
      // The hero stage is lazy-loaded; wait for the live stage to replace its placeholder.
      for (let i = 0; i < 30 && !container.querySelector('[data-testid="hero-stage"]'); i++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
      }
      const stage = container.querySelector('.mz-hero [data-testid="hero-stage"]');
      expect(stage?.getAttribute("role")).toBe("img");
      expect(stage?.getAttribute("aria-label")).toMatch(/[؀-ۿ]{3}/);
      expect(stage?.textContent).toContain("بيانات تجريبية");
      expect(container.querySelector(".mz-hero img")).toBeNull();
      expect(container.querySelector('a[hreflang="en"]')?.getAttribute("href")).toBe("/en");
      expect(container.textContent).toContain("عبر مزوّد خدمة معتمد مدمج في");
      expect(container.textContent).not.toMatch(/A-?Cube|Complyance|أكيوب|كومبلاينس/i);
      expect(container.textContent).toContain("ارفع كشف حسابك البنكي بصيغة CSV");
      expect(container.querySelector('a[href="/ar/migration-guides/zoho"] bdi')?.textContent).toBe(
        "Zoho Books"
      );
      expect(arabicModeEnglishLines()).toEqual([]);
    } finally {
      window.history.replaceState(null, "", previousUrl);
    }
  });

  it("[D1] auth and legal pages share the shell in Arabic", async () => {
    await setLocale("ar");
    await render("ForgotPassword");
    expect(arabicModeEnglishLines()).toEqual([]);
    expect(container.querySelector('[data-testid="button-back-login"]')).not.toBeNull();
    act(() => root.unmount());
    root = createRoot(container);
    await render("PrivacyPolicy");
    const { t } = await import("../../client/src/lib/i18n");
    expect(container.querySelector("h1")?.textContent).toBe(t.ar["marketing.legalPrivacyTitle"]);
    // X3: Arabic mode shows the Arabic reading copy, with a notice that the English text governs.
    expect(container.querySelector("article")?.getAttribute("lang")).toBe("ar");
    expect(container.querySelector("article")?.getAttribute("dir")).toBe("rtl");
    expect(container.textContent).toContain(t.ar["marketing.legalArabicNotice"]);
    expect(container.querySelector("article")?.textContent).toContain("سياسة الخصوصية");
    expect(arabicModeEnglishLines()).toEqual([]);
  });

  it("public pages are light only and hand the saved theme back to the app", async () => {
    const html = document.documentElement;
    const { setThemePreference } = await import("../../client/src/lib/theme");
    act(() => setThemePreference("dark"));
    expect(html.classList.contains("dark")).toBe(true);

    for (const page of ["PrivacyPolicy", "ForgotPassword", "HelpCenter"] as const) {
      await render(page);
      // One look for the public site: the homepage system has no dark variant and no switch.
      expect(html.classList.contains("dark"), page).toBe(false);
      expect(container.querySelector('[data-testid="button-theme-toggle"]'), page).toBeNull();
      // The preference itself is untouched, and the app gets it back when the page goes away.
      expect(window.localStorage.getItem("muhasib-theme")).toBe("dark");
      act(() => root.unmount());
      root = createRoot(container);
      expect(html.classList.contains("dark"), page).toBe(true);
    }

    const { default: PhaseSite } =
      await import("../../client/src/components/marketing/phase/PhaseSite");
    await act(async () => root.render(createElement(PhaseSite)));
    expect(html.classList.contains("dark")).toBe(false);
    act(() => root.unmount());
    root = createRoot(container);
    expect(html.classList.contains("dark")).toBe(true);
    act(() => setThemePreference("light"));
    expect(html.classList.contains("dark")).toBe(false);
  });

  /** The shared header and footer of a page that has one URL for both languages. */
  async function expectSharedChrome(locale: "en" | "ar") {
    const { metaText } = await import("../../client/src/components/marketing/phase/meta-text");
    const base = `/${locale}`;
    const direction = locale === "ar" ? "rtl" : "ltr";
    expect(container.querySelectorAll("header.phase-header").length).toBe(1);
    const header = container.querySelector("header.phase-header")!;
    expect(container.querySelector(".mk-header, .mk-footer")).toBeNull();
    expect(header.closest(".phase-site")?.getAttribute("dir")).toBe(direction);
    // Same destinations as the homepage header.
    expect(header.querySelector(".phase-brand")?.getAttribute("href")).toBe(base);
    const nav = header.querySelector("nav.phase-desktop");
    expect(nav?.getAttribute("aria-label")).toBe(metaText(locale, "hxNavMain"));
    for (const path of ["/product", "/services", "/tools", "/resources", "/pricing"]) {
      expect(nav?.querySelector(`a[href="${base}${path}"]`), path).not.toBeNull();
    }
    expect(header.querySelector('a.phase-primary[href="/register?step=account"]')).not.toBeNull();
    // One URL for both languages: the switch changes the language in place.
    expect(container.querySelectorAll('[data-testid="button-language-toggle"]').length).toBe(1);
    expect(header.querySelector('[data-testid="button-language-toggle"]')?.textContent).toBe(
      locale === "ar" ? "EN" : "العربية"
    );
    expect(container.querySelectorAll("footer").length).toBe(1);
    const footer = container.querySelector("footer.mz-foot")!;
    expect(footer.closest(".phase-site")?.getAttribute("dir")).toBe(direction);
    expect(footer.querySelector(`nav.mz-foot-nav a[href="${base}/about"]`)).not.toBeNull();
    expect(footer.querySelector('nav.mz-foot-nav a[href="/privacy"]')).not.toBeNull();
  }

  it.each(["en", "ar"] as const)(
    "the real /login route carries the shared header and footer in %s",
    async (locale) => {
      const originalUrl = window.location.href;
      const { useI18n, t } = await import("../../client/src/lib/i18n");
      const { queryClient } = await import("../../client/src/lib/queryClient");
      try {
        window.history.replaceState(null, "", "/login");
        await setLocale(locale);
        // Signed out: the session check fails, so the sign-in form stays.
        vi.stubGlobal(
          "fetch",
          vi.fn(async () => Response.json({}, { status: 401 }))
        );
        vi.stubGlobal(
          "matchMedia",
          vi.fn(() => ({ matches: false, addEventListener() {}, removeEventListener() {} }))
        );
        const [{ default: PublicApp }] = await Promise.all([
          import("../../client/src/PublicApp"),
          import("../../client/src/pages/Login"),
          import("../../client/src/components/marketing/PublicProviders"),
        ]);
        await act(async () => root.render(createElement(PublicApp)));
        await vi.waitFor(
          async () => {
            await act(async () => {});
            expect(container.querySelector('[data-testid="input-password"]')).not.toBeNull();
          },
          { timeout: 4000 }
        );
        await expectSharedChrome(locale);
        const main = container.querySelector("main#main-content");
        expect(container.querySelectorAll("main").length).toBe(1);
        expect(container.querySelector("a.phase-skip")?.getAttribute("href")).toBe("#main-content");
        for (const id of ["input-email", "button-login", "input-password"]) {
          expect(main?.querySelector(`[data-testid="${id}"]`), id).not.toBeNull();
        }
        expect(main?.textContent).not.toContain(t[locale]["marketing.authFooter"]);
        expect(container.textContent).toContain(t[locale]["marketing.authFooter"]);
        if (locale === "ar") expect(arabicModeEnglishLines()).toEqual([]);

        // Switching language keeps the visitor on /login, with what they have typed.
        const email = main!.querySelector<HTMLInputElement>('[data-testid="input-email"]')!;
        await act(async () => {
          Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
            email,
            "owner@example.com"
          );
          email.dispatchEvent(new Event("input", { bubbles: true }));
        });
        const other = locale === "ar" ? "en" : "ar";
        await act(async () =>
          container
            .querySelector<HTMLButtonElement>('[data-testid="button-language-toggle"]')!
            .click()
        );
        await vi.waitFor(async () => {
          await act(async () => {});
          expect(useI18n.getState().locale).toBe(other);
          expect(document.documentElement.dir).toBe(other === "ar" ? "rtl" : "ltr");
        });
        await expectSharedChrome(other);
        expect(window.location.pathname).toBe("/login");
        expect(
          container.querySelector<HTMLInputElement>('[data-testid="input-email"]')?.value
        ).toBe("owner@example.com");
      } finally {
        act(() => root.render(null));
        queryClient.clear();
        vi.unstubAllGlobals();
        window.history.replaceState(null, "", originalUrl);
      }
    },
    15000
  );

  it.each([
    ["en", "/en"],
    ["ar", "/ar"],
  ] as const)(
    "legal, help and 404 pages carry the homepage header and footer in %s",
    async (locale) => {
      await setLocale(locale);
      const { default: PublicNotFound } = await import("../../client/src/pages/PublicNotFound");
      const pages = [
        (await PAGES.PrivacyPolicy()).default,
        (await PAGES.HelpCenter()).default,
        PublicNotFound,
      ];
      for (const page of pages) {
        act(() => root.unmount());
        root = createRoot(container);
        await act(async () => root.render(createElement(page)));
        await expectSharedChrome(locale);
        expect(container.textContent).not.toMatch(/A-?Cube|Complyance|أكيوب|كومبلاينس|ZATCA/i);
      }
      const toggle = container.querySelector<HTMLButtonElement>(
        '[data-testid="button-language-toggle"]'
      )!;
      await act(async () => toggle.click());
      const { useI18n } = await import("../../client/src/lib/i18n");
      expect(useI18n.getState().locale).toBe(locale === "ar" ? "en" : "ar");
    }
  );

  it("[D1b] help, trust, migration, demo and services render without English body copy in Arabic", async () => {
    await setLocale("ar");
    for (const page of [
      "HelpCenter",
      "TrustSecurity",
      "MigrationGuides",
      "DemoWorkspace",
      "Services",
    ] as const) {
      act(() => root.unmount());
      root = createRoot(container);
      await render(page);
      expect(arabicModeEnglishLines(), page).toEqual([]);
    }
  });

  it.each(["en", "ar"] as const)(
    "[help] the review request mailto subject follows the %s locale",
    async (locale) => {
      await setLocale(locale);
      await render("HelpCenter");
      const { t } = await import("../../client/src/lib/i18n");
      const link = [...container.querySelectorAll<HTMLAnchorElement>('a[href^="mailto:"]')].find(
        (a) => a.getAttribute("href")!.includes("subject=")
      );
      expect(link).toBeDefined();
      const subject = new URL(link!.getAttribute("href")!).searchParams.get("subject");
      expect(subject).toBe(t[locale]["marketing.helpReviewMailSubject"]);
      if (locale === "ar") expect(subject).not.toBe("Migration review");
    }
  );

  it("[D1b] the product preview shows the post-D2 dashboard strip with shared money and status components", async () => {
    await render("MuhasibLanding");
    const preview = container.querySelector("figure.mk-app");
    expect(preview).not.toBeNull();
    const { t } = await import("../../client/src/lib/i18n");
    const labels = [...preview!.querySelectorAll(".mk-kpi__label")].map((el) => el.textContent);
    expect(labels).toEqual([
      t.en["marketing.previewKpiCash"],
      t.en["marketing.previewKpiReceivables"],
      t.en["marketing.previewKpiPayables"],
      t.en["marketing.previewKpiVat"],
    ]);
    // Amounts come from the shared Money component (".money"), not a marketing formatter.
    expect(preview!.querySelectorAll(".mk-kpi__value .money").length).toBe(4);
    expect(preview!.querySelector(".mk-kpi__value .money")?.textContent).toContain("212,480.50");
    // No certification-style badge anywhere on the landing page.
    expect(container.textContent).not.toMatch(/UAE Tax Ready/i);
  });

  it("[D1] pricing keeps the plan matrix and drops unbacked promises", async () => {
    await render("Pricing");
    const text = container.textContent ?? "";
    for (const claim of UNSUPPORTED_CLAIMS) {
      expect(text, String(claim)).not.toMatch(claim);
    }
    // WQ7: no Free plan card (the trial is of the top plan). A1 adds the Practice, Managed and
    // E-invoicing cards beside the three tier plans.
    const cards = [...container.querySelectorAll('[data-testid^="card-plan-"]')].map((n) =>
      n.getAttribute("data-testid")
    );
    expect(cards).not.toContain("card-plan-free");
    expect(cards).toEqual(
      expect.arrayContaining([
        "card-plan-starter",
        "card-plan-professional",
        "card-plan-enterprise",
        "card-plan-einvoice",
      ])
    );
    expect(cards).toHaveLength(6);
    expect(container.querySelector('[data-testid="button-plan-enterprise"]')?.tagName).toBe("A");
  });

  it.each([
    [
      "en",
      "read-only",
      "UAE e-invoicing is built in and included on every plan, delivered through an accredited service provider.",
    ],
    [
      "ar",
      "للقراءة فقط",
      "الفوترة الإلكترونية في الإمارات مدمجة ومشمولة في كل باقة، وتتم عبر مزوّد خدمة معتمد.",
    ],
  ] as const)(
    "explains trial expiry and included e-invoicing in %s pricing",
    async (locale, lock, einvoicing) => {
      await setLocale(locale);
      await render("Pricing");
      expect(container.textContent).toContain(lock);
      expect(container.textContent).toContain(einvoicing);
      expect(container.textContent).not.toMatch(/A-?Cube|Complyance/i);
    }
  );
});
