// @vitest-environment jsdom
/**
 * T-860: mobile More sheet driven by the sidebar nav config.
 * Verifies everyday-first ordering, the "All sections" specialist disclosure,
 * role-based hiding (customer vs admin), one-tap language switch, and Arabic copy.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const currentUser = vi.hoisted(() => ({
  current: {
    id: "u-customer",
    isAdmin: false,
    userType: "customer",
    firmRole: null,
  } as Record<string, unknown>,
}));

const sessionActions = vi.hoisted(() => ({
  toggleLanguage: vi.fn(),
  signOut: vi.fn(),
  locale: "en" as "en" | "ar",
}));

vi.mock("@/hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ data: currentUser.current }),
}));

vi.mock("@/hooks/useSessionActions", () => ({
  useSessionActions: () => sessionActions,
}));

let container: HTMLDivElement;
let root: Root;

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  currentUser.current = {
    id: "u-customer",
    isAdmin: false,
    userType: "customer",
    firmRole: null,
  };
  sessionActions.toggleLanguage.mockReset();
  sessionActions.signOut.mockReset();
  sessionActions.locale = "en";
  vi.stubGlobal("innerWidth", 390);
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches: query === "(max-width: 767px)",
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
    onchange: null,
  }));
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  act(() => root.unmount());
  container.remove();
  window.history.pushState({}, "", "/");
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale("en"));
  vi.unstubAllGlobals();
});

async function renderAndOpenMore(): Promise<HTMLElement> {
  const { MobileNav } = await import("../../client/src/components/MobileNav");
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(MobileNav)));
  });
  const more = container.querySelector<HTMLButtonElement>(
    '.mobile-nav-tab[aria-haspopup="dialog"]'
  );
  expect(more).not.toBeNull();
  await act(async () => {
    more!.click();
  });
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]');
  expect(sheet).not.toBeNull();
  return sheet!;
}

describe("T-860: mobile More sheet", () => {
  it("lists every everyday row before every specialist row in DOM order", async () => {
    const sheet = await renderAndOpenMore();
    const specialistContainer = sheet.querySelector<HTMLElement>(
      '[data-testid="mobile-more-specialist"]'
    );
    expect(specialistContainer).not.toBeNull();

    const allRows = [
      ...sheet.querySelectorAll<HTMLElement>(
        '[data-testid="mobile-more-nav"] .mobile-nav-more-row'
      ),
    ];
    const nonSpecialistRows = allRows.filter((el) => !specialistContainer!.contains(el));
    const coreRows = nonSpecialistRows.filter(
      (el) => el.getAttribute("data-testid") !== "mobile-more-all-sections"
    );
    const specialistRows = allRows.filter((el) => specialistContainer!.contains(el));

    expect(coreRows.length).toBeGreaterThan(0);
    expect(specialistRows.length).toBeGreaterThan(0);

    const quotesRow = sheet.querySelector('[data-testid="mobile-more-quotes"]');
    expect(quotesRow).not.toBeNull();
    expect(specialistContainer!.contains(quotesRow)).toBe(false);

    for (const coreRow of nonSpecialistRows) {
      for (const specRow of specialistRows) {
        expect(
          Boolean(coreRow.compareDocumentPosition(specRow) & Node.DOCUMENT_POSITION_FOLLOWING)
        ).toBe(true);
      }
    }

    // No empty section headings and no <details> elements.
    const groups = [...sheet.querySelectorAll<HTMLElement>(".mobile-nav-more-group")];
    for (const group of groups) {
      expect(group.querySelectorAll(".mobile-nav-more-row").length).toBeGreaterThan(0);
    }
    expect(sheet.querySelector("details")).toBeNull();
  });

  it('toggles specialist items via "All sections" and resets on sheet close', async () => {
    const sheet = await renderAndOpenMore();
    const allSectionsBtn = sheet.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-more-all-sections"]'
    );
    const specialistContainer = sheet.querySelector<HTMLElement>(
      '[data-testid="mobile-more-specialist"]'
    );
    const purchaseOrdersRow = sheet.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-more-purchaseOrders"]'
    );

    expect(allSectionsBtn).not.toBeNull();
    expect(allSectionsBtn!.getAttribute("aria-expanded")).toBe("false");
    expect(allSectionsBtn!.getAttribute("aria-controls")).toBe("mobile-more-specialist");
    expect(allSectionsBtn!.textContent).toContain("All sections");
    expect(specialistContainer).not.toBeNull();
    expect(specialistContainer!.hasAttribute("hidden")).toBe(true);
    expect(purchaseOrdersRow).not.toBeNull();
    expect(specialistContainer!.contains(purchaseOrdersRow)).toBe(true);

    await act(async () => {
      allSectionsBtn!.click();
    });

    expect(allSectionsBtn!.getAttribute("aria-expanded")).toBe("true");
    expect(specialistContainer!.hasAttribute("hidden")).toBe(false);
    expect(purchaseOrdersRow!.closest("[hidden]")).toBeNull();

    // Closing the sheet resets the click-driven expanded state.
    await act(async () => {
      sheet.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    });
    expect(document.querySelector('[role="dialog"]')).toBeNull();

    const more = container.querySelector<HTMLButtonElement>(
      '.mobile-nav-tab[aria-haspopup="dialog"]'
    )!;
    await act(async () => {
      more.click();
    });
    const reopened = document.querySelector<HTMLElement>('[role="dialog"]')!;
    const reopenedBtn = reopened.querySelector('[data-testid="mobile-more-all-sections"]');
    const reopenedSpecialist = reopened.querySelector('[data-testid="mobile-more-specialist"]');
    expect(reopenedBtn?.getAttribute("aria-expanded")).toBe("false");
    expect(reopenedSpecialist?.hasAttribute("hidden")).toBe(true);
  });

  it("auto-expands specialist items when the active route is a specialist destination", async () => {
    window.history.pushState({}, "", "/purchase-orders");
    const sheet = await renderAndOpenMore();
    const allSectionsBtn = sheet.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-more-all-sections"]'
    );
    const specialistContainer = sheet.querySelector<HTMLElement>(
      '[data-testid="mobile-more-specialist"]'
    );
    const purchaseOrdersRow = sheet.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-more-purchaseOrders"]'
    );

    expect(allSectionsBtn?.getAttribute("aria-expanded")).toBe("true");
    expect(specialistContainer?.hasAttribute("hidden")).toBe(false);
    expect(purchaseOrdersRow?.getAttribute("aria-current")).toBe("page");
  });

  it("hides admin and firm items for customers and renders admin items for admins", async () => {
    const customerSheet = await renderAndOpenMore();
    expect(customerSheet.querySelector('[data-testid="mobile-more-adminDashboard"]')).toBeNull();
    expect(customerSheet.querySelector('[data-testid="mobile-more-firmCommandCenter"]')).toBeNull();

    const customerTestIds = [
      ...customerSheet.querySelectorAll<HTMLElement>(
        '[data-testid="mobile-more-nav"] .mobile-nav-more-row'
      ),
    ].map((el) => el.getAttribute("data-testid") ?? "");
    expect(customerTestIds.some((id) => /admin|firm/i.test(id))).toBe(false);

    const customerHrefs = [
      ...customerSheet.querySelectorAll<HTMLElement>('[data-testid="mobile-more-nav"] [href]'),
    ].map((el) => el.getAttribute("href") ?? "");
    expect(customerHrefs.some((href) => href.includes("admin") || href.includes("/firm/"))).toBe(
      false
    );

    act(() => root.unmount());
    root = createRoot(container);
    currentUser.current = {
      id: "u-admin",
      isAdmin: true,
      userType: "customer",
      firmRole: null,
    };

    const adminSheet = await renderAndOpenMore();
    expect(adminSheet.querySelector('[data-testid="mobile-more-adminDashboard"]')).not.toBeNull();
  });

  it("calls toggleLanguage once on a single tap of the language switch", async () => {
    const sheet = await renderAndOpenMore();
    const langBtn = sheet.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-language-toggle"]'
    );
    expect(langBtn).not.toBeNull();

    await act(async () => {
      langBtn!.click();
    });
    expect(sessionActions.toggleLanguage).toHaveBeenCalledTimes(1);
  });

  it('renders "جميع الأقسام" on the All sections button in Arabic locale', async () => {
    const { useI18n } = await import("../../client/src/lib/i18n");
    act(() => useI18n.getState().setLocale("ar"));
    sessionActions.locale = "ar";

    const sheet = await renderAndOpenMore();
    const allSectionsBtn = sheet.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-more-all-sections"]'
    );
    expect(allSectionsBtn).not.toBeNull();
    expect(allSectionsBtn!.textContent).toContain("جميع الأقسام");
  });
});
