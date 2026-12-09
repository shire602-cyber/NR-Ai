// @vitest-environment jsdom
/**
 * Behaviour tests for the real AppSidebar rendered in jsdom (replaces the former
 * source-text assertions in i18n-sidebar-titles, document-chasing-boundary,
 * whatsapp-boundary and i18n-route-consolidation): every group is expanded and the
 * rendered links/labels are inspected.
 */
import { readFileSync } from "node:fs";
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const user = vi.hoisted(() => ({
  current: { isAdmin: true, userType: "customer", firmRole: "firm_owner" } as Record<
    string,
    unknown
  >,
}));

vi.mock("@/hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ data: user.current }),
}));
const activeCompany = vi.hoisted(() => ({
  current: { addressCountry: "AE" } as { addressCountry: string } | undefined,
}));
vi.mock("@/components/ActiveCompanyProvider", () => ({
  useActiveCompany: () => ({ isFirmContext: false, company: activeCompany.current }),
}));
vi.mock("@/components/CompanySwitcher", () => ({ CompanySwitcher: () => null }));
vi.mock("@/components/RTLProvider", () => ({
  useRTL: () => ({ isRTL: false, rtlValue: (a: unknown) => a }),
}));
vi.mock("@/components/FirmRouteAccess", async (orig) => {
  const actual = await orig<typeof import("../../client/src/components/FirmRouteAccess")>();
  return {
    ...actual,
    useFirmAccess: () => ({ canAccessFirm: true, isNr: true, role: "firm_owner" }),
  };
});

import { loadLocale, t as catalogs, useI18n } from "../../client/src/lib/i18n";
import { SidebarProvider } from "../../client/src/components/ui/sidebar";

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  window.scrollTo = () => undefined;
  window.matchMedia =
    window.matchMedia ||
    ((q: string) =>
      ({
        matches: false,
        media: q,
        addEventListener() {},
        removeEventListener() {},
        addListener() {},
        removeListener() {},
        dispatchEvent: () => false,
        onchange: null,
      }) as unknown as MediaQueryList);
});

beforeEach(() => {
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});
afterEach(() => {
  user.current = { isAdmin: true, userType: "customer", firmRole: "firm_owner" };
  activeCompany.current = { addressCountry: "AE" };
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  act(() => useI18n.getState().setLocale("en"));
});

/** Render the sidebar, open every group, and return rendered links, labels and group buttons. */
async function renderSidebar(
  currentUser: Record<string, unknown> = user.current,
  opts: { expandMore?: boolean; skipGroupClicks?: boolean } = {}
) {
  user.current = currentUser;
  const { AppSidebar } = await import("../../client/src/components/layout/AppSidebar");
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(SidebarProvider, null, createElement(AppSidebar))
      )
    );
  });
  const links = new Map<string, string>();
  const groupButtons = [...container.querySelectorAll<HTMLElement>('[data-testid^="group-"]')];
  const collect = () => {
    for (const a of container.querySelectorAll<HTMLAnchorElement>("a[href]")) {
      links.set(a.getAttribute("href")!, a.getAttribute("title") ?? a.textContent ?? "");
    }
  };
  for (const btn of opts.skipGroupClicks ? [] : groupButtons) {
    await act(async () => {
      btn.click();
    });
    if (opts.expandMore !== false) {
      // T-808: specialist items sit behind each group's "More" disclosure.
      for (const more of container.querySelectorAll<HTMLElement>(
        '[data-testid^="more-"][aria-expanded="false"]'
      )) {
        await act(async () => {
          more.click();
        });
      }
    }
    collect();
  }
  collect();
  return {
    links,
    groupKeys: groupButtons.map((b) => b.getAttribute("data-testid")!.replace("group-", "")),
    text: container.textContent ?? "",
  };
}

describe("AppSidebar navigation (rendered)", () => {
  it("CL-B: Settings has one company entry and one user-management entry", async () => {
    const { links } = await renderSidebar({ isAdmin: false, userType: "customer", firmRole: null });
    // WP-A (spec 3.5): the sidebar's single Settings entry opens /settings/company; the company
    // and team pages are reached through the settings sub-nav (SettingsLayout).
    expect(container.querySelector('[data-testid="group-settings"]')).not.toBeNull();
    const { SETTINGS_NAV } = await import("../../client/src/components/layout/settings-nav");
    const settingsHrefs = SETTINGS_NAV.map((item) => item.href);
    expect(settingsHrefs.filter((href) => href === "/settings/company")).toHaveLength(1);
    expect(settingsHrefs.filter((href) => href === "/team")).toHaveLength(1);
    expect(settingsHrefs).not.toContain("/company-profile");
    expect(links.has("/company-profile")).toBe(false);
    expect(links.has("/admin/users")).toBe(false);
    expect(links.has("/referrals")).toBe(false);
  });

  it("T-831: settings nav groups every link once under Business / Accounting & tax / System", async () => {
    const { SETTINGS_NAV, SETTINGS_NAV_GROUPS } =
      await import("../../client/src/components/layout/settings-nav");
    expect(SETTINGS_NAV_GROUPS.map((g) => g.id)).toEqual(["business", "accountingTax", "system"]);
    const keys = SETTINGS_NAV.map((i) => i.key);
    expect(new Set(keys).size).toBe(keys.length);
    expect(SETTINGS_NAV.every((i) => i.group)).toBe(true);
    const einv = SETTINGS_NAV.find((i) => i.href === "/settings/einvoicing");
    expect(einv?.group).toBe("accountingTax");
    // Customer-facing settings never carry WhatsApp or document chasing.
    expect(keys.join(" ")).not.toMatch(/whatsapp|chasing/i);
    for (const locale of ["en", "ar"]) {
      const cat = JSON.parse(
        readFileSync(`client/src/locales/${locale}/components.json`, "utf8")
      ) as Record<string, string>;
      for (const g of SETTINGS_NAV_GROUPS) expect(cat[g.labelKey]).toBeTruthy();
      expect(cat["components.ui.settingsNav.einvoicing"]).toBeTruthy();
    }
  });

  it("STEP2: Saudi ZATCA is removed: no /settings/zatca link or ZATCA label for any company country, in en and ar", async () => {
    const customer = { isAdmin: false, userType: "customer", firmRole: null };
    for (const locale of ["en", "ar"] as const) {
      for (const addressCountry of ["SA", "AE"]) {
        act(() => useI18n.getState().setLocale(locale));
        activeCompany.current = { addressCountry };
        const { links, text } = await renderSidebar(customer);
        expect(links.has("/settings/zatca"), `${locale}/${addressCountry}`).toBe(false);
        expect(text, `${locale}/${addressCountry}`).not.toMatch(/zatca|زاتكا|هيئة الزكاة/i);
        act(() => root.unmount());
        root = createRoot(container);
      }
    }
  });

  it("CL-B: the firm workspace group is NR-only (customers never see /firm links)", async () => {
    const { links } = await renderSidebar({ isAdmin: false, userType: "customer", firmRole: null });
    expect([...links.keys()].filter((href) => href.startsWith("/firm/"))).toEqual([]);
  });

  it.each(["en", "ar"] as const)(
    "R18-02: every rendered sidebar label is translated in %s, not a raw key",
    async (locale) => {
      act(() => useI18n.getState().setLocale(locale));
      const { links } = await renderSidebar();
      // WP-A regroup (spec 3.5): settings collapsed into one entry; still 35+ destinations.
      expect(links.size).toBeGreaterThan(35);
      const raw = [...links.values()].filter((label) => /^[A-Za-z]+(\.[A-Za-z]+)*$/.test(label));
      if (locale === "ar") expect(raw).toEqual([]);
      else expect(raw.filter((label) => label.includes("."))).toEqual([]);
    }
  );

  it("R18-02: the portal section headings are translated; the staff sidebar has no Overview/Operations labels", async () => {
    const { text } = await renderSidebar();
    expect(text).not.toMatch(/Overview|Operations/);
    expect(catalogs.en["shell.nav.more"]).toBe("More");
    expect(catalogs.en["shell.nav.fewer"]).toBeTruthy();
    expect(catalogs.ar["shell.nav.more"]).toMatch(/[؀-ۿ]/);
    expect(catalogs.ar["shell.nav.fewer"]).toMatch(/[؀-ۿ]/);
    for (const key of ["sidebarWorkspace", "sidebarDocuments", "sidebarInsights"]) {
      expect(catalogs.en[`shell.${key}`], key).toBeTruthy();
      expect(catalogs.ar[`shell.${key}`], key).toMatch(/[؀-ۿ]/);
    }
  });

  it("keeps document chasing inside the NR firm namespace and WhatsApp out of the shell", async () => {
    const { links, text } = await renderSidebar();
    expect(links.has("/firm/document-chasing")).toBe(true);
    expect(links.has("/document-chasing")).toBe(false);
    expect(text).not.toMatch(/whatsapp/i);
    expect([...links.keys()].some((href) => /whatsapp/i.test(href))).toBe(false);
  });

  it("R20-08/R15-09: consolidated pages are reached through one canonical sidebar entry", async () => {
    const { links, groupKeys } = await renderSidebar();
    // Integrations moved into the settings sub-nav (SettingsLayout), still one canonical entry.
    const { SETTINGS_NAV } = await import("../../client/src/components/layout/settings-nav");
    const settingsHrefs = SETTINGS_NAV.map((item) => item.href);
    expect(settingsHrefs).toContain("/integrations-hub");
    expect(settingsHrefs).not.toContain("/integrations");
    expect(links.has("/integrations")).toBe(false);
    expect(links.has("/admin/clients")).toBe(false);
    expect(links.has("/advanced-reports")).toBe(false);
    expect(links.has("/analytics")).toBe(false);
    expect(groupKeys).toContain("ai");
  });

  it.each(["en", "ar"] as const)(
    "WP-A (spec 3.5): no group has more than 7 items and no label exceeds 22 characters (%s)",
    async (locale) => {
      act(() => useI18n.getState().setLocale(locale));
      await renderSidebar();
      const buttons = [...container.querySelectorAll<HTMLElement>('[data-testid^="group-"]')];
      expect(buttons.length).toBeGreaterThanOrEqual(10);
      for (const btn of buttons) {
        // Open only this group (accordion) and count its rendered children.
        if (!btn.closest("li")?.querySelector("ul")) {
          await act(async () => {
            btn.click();
          });
        }
        const label = btn.querySelector("span")?.textContent ?? "";
        expect(label.length, label).toBeLessThanOrEqual(22);
        const children = btn.closest("li")?.querySelectorAll("ul a[href]") ?? [];
        expect(children.length, label).toBeLessThanOrEqual(7);
        for (const a of children) {
          expect(
            (a.getAttribute("title") ?? "").length,
            a.getAttribute("title")!
          ).toBeLessThanOrEqual(22);
        }
      }
    }
  );

  it("WP-A (spec 3.5): Settings is one entry and the tagline is gone", async () => {
    const { links, text } = await renderSidebar();
    expect(container.querySelector('[data-testid="group-settings"]')).not.toBeNull();
    for (const href of [
      "/team",
      "/subscription",
      "/developer-settings",
      "/notification-preferences",
    ]) {
      expect(links.has(href), href).toBe(false);
    }
    expect(text).not.toContain(catalogs.en.smartAccounting ?? "Smart Accounting");
    expect(links.has("/settings/zatca")).toBe(false);
  });

  describe("T-808: specialist items behind a per-group More disclosure", () => {
    const owner = { id: "u-owner", isAdmin: false, userType: "customer", firmRole: null };
    const SPECIALIST = [
      "/purchase-orders",
      "/expense-claims",
      "/fixed-assets",
      "/budgets",
      "/cost-centers",
      "/exchange-rates",
      "/month-end",
      "/vat-bad-debt-relief",
      "/tax-return-archive",
      "/evidence-center",
    ];
    const moreBtn = (key: string) =>
      container.querySelector<HTMLButtonElement>(`[data-testid="more-${key}"]`);
    const openAccounting = async () => {
      if (moreBtn("accounting")) return;
      await act(async () => {
        container.querySelector<HTMLElement>('[data-testid="group-accounting"]')!.click();
      });
    };
    const hrefs = () =>
      [...container.querySelectorAll<HTMLAnchorElement>("a[href]")].map((a) =>
        a.getAttribute("href")
      );

    afterEach(() => window.history.pushState({}, "", "/"));

    it("hides specialist items by default and shows them on expanding", async () => {
      await renderSidebar(owner, { expandMore: false, skipGroupClicks: true });
      await openAccounting();
      for (const href of SPECIALIST) expect(hrefs(), href).not.toContain(href);
      expect(hrefs()).toContain("/journal");
      const btn = moreBtn("accounting")!;
      expect(btn.getAttribute("aria-expanded")).toBe("false");
      expect(btn.textContent).toContain("More");
      await act(async () => {
        btn.click();
      });
      expect(moreBtn("accounting")!.getAttribute("aria-expanded")).toBe("true");
      expect(moreBtn("accounting")!.textContent).toContain("Fewer");
      expect(hrefs()).toEqual(expect.arrayContaining(["/fixed-assets", "/cost-centers"]));
    });

    it("keeps every route reachable once More is expanded", async () => {
      const { links } = await renderSidebar(owner);
      for (const href of SPECIALIST) expect(links.has(href), href).toBe(true);
    });

    it("opens the group when the current route is one of its specialist items", async () => {
      window.history.pushState({}, "", "/cost-centers");
      await renderSidebar(owner, { expandMore: false, skipGroupClicks: true });
      await openAccounting();
      expect(moreBtn("accounting")!.getAttribute("aria-expanded")).toBe("true");
      expect(hrefs()).toContain("/cost-centers");
    });

    it("remembers the state per user and group", async () => {
      await renderSidebar(owner, { expandMore: false, skipGroupClicks: true });
      await openAccounting();
      await act(async () => {
        moreBtn("accounting")!.click();
      });
      expect(localStorage.getItem("sidebar-more:u-owner:accounting")).toBe("1");
      expect(localStorage.getItem("sidebar-more:u-owner:purchases")).toBeNull();
      act(() => root.unmount());
      root = createRoot(container);
      await renderSidebar(owner, { expandMore: false, skipGroupClicks: true });
      await openAccounting();
      expect(moreBtn("accounting")!.getAttribute("aria-expanded")).toBe("true");
      act(() => root.unmount());
      root = createRoot(container);
      // Another user on the same browser starts collapsed.
      await renderSidebar(
        { ...owner, id: "u-other" },
        { expandMore: false, skipGroupClicks: true }
      );
      await openAccounting();
      expect(moreBtn("accounting")!.getAttribute("aria-expanded")).toBe("false");
    });

    it("opens by default for firm users and remembers an explicit collapse", async () => {
      const firm = { id: "u-firm", isAdmin: false, userType: "customer", firmRole: "firm_admin" };
      await renderSidebar(firm, { expandMore: false, skipGroupClicks: true });
      await openAccounting();
      expect(moreBtn("accounting")!.getAttribute("aria-expanded")).toBe("true");
      expect(hrefs()).toContain("/fixed-assets");
      await act(async () => {
        moreBtn("accounting")!.click();
      });
      expect(localStorage.getItem("sidebar-more:u-firm:accounting")).toBe("0");
      act(() => root.unmount());
      root = createRoot(container);
      await renderSidebar(firm, { expandMore: false, skipGroupClicks: true });
      await openAccounting();
      expect(moreBtn("accounting")!.getAttribute("aria-expanded")).toBe("false");
    });
  });

  it("Reports stays one direct /reports item with no children", async () => {
    const { links } = await renderSidebar();
    expect([...links.keys()].filter((href) => href.startsWith("/reports"))).toEqual([]);
  });
});
