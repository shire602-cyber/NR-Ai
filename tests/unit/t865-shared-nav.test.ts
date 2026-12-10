// @vitest-environment jsdom
/**
 * T-865 / T-866 / T-1026: shared client-portal nav config across AppSidebar and MobileNav,
 * and plan lock badges on direct top-level sidebar links.
 */
import { createElement, act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const currentUser = vi.hoisted(() => ({
  current: {
    id: "u-client",
    isAdmin: false,
    userType: "client",
    firmRole: null,
  } as Record<string, unknown>,
}));

const sessionActions = vi.hoisted(() => ({
  toggleLanguage: vi.fn(),
  signOut: vi.fn(),
  locale: "en" as "en" | "ar",
}));

const subscriptionState = vi.hoisted(() => ({
  enforcement: false,
  isReadOnly: false,
  lockedFeatures: new Set<string>(),
}));

const disabledFeatures = vi.hoisted(() => ({
  current: [] as string[],
}));

vi.mock("@/hooks/useCurrentUser", () => ({
  useCurrentUser: () => ({ data: currentUser.current }),
}));

vi.mock("@/hooks/useDisabledFeatures", async (orig) => {
  const actual = await orig<typeof import("../../client/src/hooks/useDisabledFeatures")>();
  return {
    ...actual,
    useDisabledFeatures: () => disabledFeatures.current,
  };
});

vi.mock("@/hooks/useSessionActions", () => ({
  useSessionActions: () => sessionActions,
}));

vi.mock("@/hooks/useSubscription", () => ({
  useSubscription: () => ({
    enforcement: subscriptionState.enforcement,
    isReadOnly: subscriptionState.isReadOnly,
    canWrite: (feature: string) => !subscriptionState.lockedFeatures.has(feature),
    canAccess: () => true,
    trial: null,
    chosenPlan: null,
    activationRequestedAt: null,
  }),
}));

vi.mock("@/components/ActiveCompanyProvider", () => ({
  useActiveCompany: () => ({
    isFirmContext: false,
    company: { addressCountry: "AE" },
    companyId: null,
  }),
}));

vi.mock("@/components/CompanySwitcher", () => ({
  CompanySwitcher: () => null,
}));

vi.mock("@/components/RTLProvider", () => ({
  useRTL: () => ({ isRTL: false, rtlValue: (a: unknown) => a }),
}));

let container: HTMLDivElement;
let root: Root;

function setViewport(mobile: boolean) {
  vi.stubGlobal("innerWidth", mobile ? 390 : 1280);
  vi.stubGlobal("matchMedia", (query: string) => ({
    media: query,
    matches: mobile ? query === "(max-width: 767px)" : false,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
    addListener: vi.fn(),
    removeListener: vi.fn(),
    dispatchEvent: vi.fn(() => false),
    onchange: null,
  }));
}

beforeAll(async () => {
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
  window.scrollTo = () => undefined;
});

beforeEach(() => {
  currentUser.current = {
    id: "u-client",
    isAdmin: false,
    userType: "client",
    firmRole: null,
  };
  sessionActions.toggleLanguage.mockReset();
  sessionActions.signOut.mockReset();
  sessionActions.locale = "en";
  subscriptionState.enforcement = false;
  subscriptionState.isReadOnly = false;
  subscriptionState.lockedFeatures = new Set<string>();
  disabledFeatures.current = [];
  container = document.createElement("div");
  document.body.appendChild(container);
  root = createRoot(container);
});

afterEach(async () => {
  act(() => root.unmount());
  container.remove();
  localStorage.clear();
  window.history.pushState({}, "", "/");
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale("en"));
  vi.unstubAllGlobals();
});

async function renderSidebar(): Promise<void> {
  setViewport(false);
  const { AppSidebar } = await import("../../client/src/components/layout/AppSidebar");
  const { SidebarProvider } = await import("../../client/src/components/ui/sidebar");
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  await act(async () => {
    root.render(
      createElement(
        QueryClientProvider,
        { client: qc },
        createElement(SidebarProvider, null, createElement(AppSidebar))
      )
    );
  });
}

async function renderAndOpenMore(): Promise<HTMLElement> {
  setViewport(true);
  const { MobileNav } = await import("../../client/src/components/MobileNav");
  const { t: catalogs } = await import("../../client/src/lib/i18n");
  const qc = new QueryClient({ defaultOptions: { queries: { retry: false, enabled: false } } });
  await act(async () => {
    root.render(createElement(QueryClientProvider, { client: qc }, createElement(MobileNav)));
  });
  const more = container.querySelector<HTMLButtonElement>(
    `.mobile-nav-tab[aria-label="${catalogs.en["shell.navMore"]}"]`
  );
  expect(more).not.toBeNull();
  await act(async () => {
    more!.click();
  });
  const sheet = document.querySelector<HTMLElement>('[role="dialog"]');
  expect(sheet).not.toBeNull();
  return sheet!;
}

describe("T-865 / T-866 / T-1026: shared client nav and direct sidebar locks", () => {
  it("client sidebar renders the nav-config client destinations in order", async () => {
    const {
      CLIENT_PORTAL_COMPLIANCE_ITEMS,
      CLIENT_PORTAL_DOCUMENT_ITEMS,
      CLIENT_PORTAL_HOME_ITEM,
      CLIENT_PORTAL_INSIGHTS_ITEM,
    } = await import("../../client/src/components/layout/nav-config");

    await renderSidebar();

    const expectedItems = [
      CLIENT_PORTAL_HOME_ITEM,
      ...CLIENT_PORTAL_DOCUMENT_ITEMS,
      ...CLIENT_PORTAL_COMPLIANCE_ITEMS,
      CLIENT_PORTAL_INSIGHTS_ITEM,
    ];

    const links = [...container.querySelectorAll<HTMLAnchorElement>('[role="navigation"] a[href]')];
    expect(links.map((a) => a.getAttribute("href"))).toEqual(expectedItems.map((i) => i.url));
    expect(links.map((a) => a.getAttribute("data-testid"))).toEqual(
      expectedItems.map((i) => `link-${i.titleKey}`)
    );
  });

  it("client mobile sheet lists the sidebar client destinations and Settings only", async () => {
    const { CLIENT_PORTAL_COMPLIANCE_ITEMS, CLIENT_PORTAL_DOCUMENT_ITEMS, itemIsActive } =
      await import("../../client/src/components/layout/nav-config");

    window.history.pushState({}, "", "/document-vault");
    const sheet = await renderAndOpenMore();

    const expectedTestIds = [
      ...CLIENT_PORTAL_DOCUMENT_ITEMS.map((item) => `mobile-more-${item.titleKey}`),
      ...CLIENT_PORTAL_COMPLIANCE_ITEMS.map((item) => `mobile-more-${item.titleKey}`),
      "mobile-more-settings",
    ];

    const rows = [
      ...sheet.querySelectorAll<HTMLButtonElement>(
        '[data-testid="mobile-more-nav"] .mobile-nav-more-row'
      ),
    ];
    expect(rows.map((row) => row.getAttribute("data-testid"))).toEqual(expectedTestIds);

    expect(sheet.querySelector('[data-testid="mobile-more-dashboard"]')).toBeNull();
    expect(sheet.querySelector('[data-testid="mobile-more-reports"]')).toBeNull();
    expect(sheet.querySelector('[data-testid="mobile-more-all-sections"]')).toBeNull();
    expect(sheet.querySelector('[data-testid="mobile-language-toggle"]')).not.toBeNull();

    const docRow = sheet.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-more-documentVault"]'
    );
    expect(docRow?.getAttribute("aria-current")).toBe("page");
    expect(
      itemIsActive("/compliance-calendar?view=list", { url: "/compliance-calendar?view=list" })
    ).toBe(true);

    const settingsRow = sheet.querySelector<HTMLButtonElement>(
      '[data-testid="mobile-more-settings"]'
    );
    expect(settingsRow).not.toBeNull();
    await act(async () => {
      settingsRow!.click();
    });
    expect(window.location.pathname).toBe("/settings/company");
  });

  it("marks only Document vault active on /document-vault", async () => {
    window.history.pushState({}, "", "/document-vault");
    const sheet = await renderAndOpenMore();

    const activeRows = [...sheet.querySelectorAll<HTMLButtonElement>('[aria-current="page"]')];
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0].getAttribute("data-testid")).toBe("mobile-more-documentVault");
    expect(
      sheet.querySelector('[data-testid="mobile-more-settings"]')?.getAttribute("aria-current")
    ).toBeNull();
  });

  it("marks only Task centre active on /compliance-calendar?view=list", async () => {
    window.history.pushState({}, "", "/compliance-calendar?view=list");
    const sheet = await renderAndOpenMore();

    const activeRows = [...sheet.querySelectorAll<HTMLButtonElement>('[aria-current="page"]')];
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0].getAttribute("data-testid")).toBe("mobile-more-taskCenter");
    expect(
      sheet
        .querySelector('[data-testid="mobile-more-complianceCalendar"]')
        ?.getAttribute("aria-current")
    ).toBeNull();
  });

  it("marks only Compliance calendar active on /compliance-calendar", async () => {
    window.history.pushState({}, "", "/compliance-calendar");
    const sheet = await renderAndOpenMore();

    const activeRows = [...sheet.querySelectorAll<HTMLButtonElement>('[aria-current="page"]')];
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0].getAttribute("data-testid")).toBe("mobile-more-complianceCalendar");
    expect(
      sheet.querySelector('[data-testid="mobile-more-taskCenter"]')?.getAttribute("aria-current")
    ).toBeNull();
  });

  it("hides disabled feature routes in the client mobile sheet", async () => {
    disabledFeatures.current = ["corporateTax"];
    window.history.pushState({}, "", "/dashboard");
    const sheet = await renderAndOpenMore();

    expect(sheet.querySelector('[data-testid="mobile-more-corporateTax"]')).toBeNull();
    expect(sheet.querySelector('[data-testid="mobile-more-vatFiling"]')).not.toBeNull();
    expect(sheet.querySelector('[data-testid="mobile-more-complianceCalendar"]')).not.toBeNull();
    expect(sheet.querySelector('[data-testid="mobile-more-taxReturnArchive"]')).not.toBeNull();
    expect(sheet.querySelector('[data-testid="mobile-more-taskCenter"]')).not.toBeNull();
  });

  it("non-client mobile sheet keeps the grouped navigation sections", async () => {
    currentUser.current = {
      id: "u-customer",
      isAdmin: false,
      userType: "customer",
      firmRole: null,
    };

    const sheet = await renderAndOpenMore();

    expect(sheet.querySelector('[data-testid="mobile-more-quotes"]')).not.toBeNull();
    expect(sheet.querySelector('[data-testid="mobile-more-settings"]')).not.toBeNull();
    expect(sheet.querySelector('[data-testid="mobile-more-all-sections"]')).not.toBeNull();
    expect(sheet.querySelector('[data-testid="mobile-more-documentVault"]')).toBeNull();
  });

  it("shows the plan lock indicator on locked direct sidebar links", async () => {
    currentUser.current = {
      id: "u-customer",
      isAdmin: false,
      userType: "customer",
      firmRole: null,
    };
    subscriptionState.enforcement = true;
    subscriptionState.lockedFeatures = new Set(["payroll", "aiAssistant", "corporateTax"]);

    await renderSidebar();

    const payrollLock = container.querySelector('[data-testid="nav-lock-group-payroll"]');
    expect(payrollLock).not.toBeNull();
    expect(payrollLock?.closest('[data-testid="group-payroll"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="nav-lock-group-ai"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="nav-lock-group-inventory"]')).toBeNull();
    expect(container.querySelector('[data-testid="nav-lock-dashboard"]')).toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    currentUser.current = {
      id: "u-client",
      isAdmin: false,
      userType: "client",
      firmRole: null,
    };

    await renderSidebar();

    const ctLock = container.querySelector('[data-testid="nav-lock-corporateTax"]');
    expect(ctLock).not.toBeNull();
    expect(ctLock?.closest('[data-testid="link-corporateTax"]')).not.toBeNull();
    expect(container.querySelector('[data-testid="nav-lock-documentVault"]')).toBeNull();

    act(() => root.unmount());
    root = createRoot(container);
    currentUser.current = {
      id: "u-customer",
      isAdmin: false,
      userType: "customer",
      firmRole: null,
    };
    subscriptionState.enforcement = false;

    await renderSidebar();

    expect(container.querySelector('[data-testid="nav-lock-group-payroll"]')).toBeNull();
  });
});
