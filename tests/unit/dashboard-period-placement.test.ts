// @vitest-environment jsdom
/**
 * T-839 (dashboard-08): the period selector lives directly above the Performance section it
 * controls (not in DashboardHero), and Position today carries an "As of today" caption.
 */
import { onlineManager } from "@tanstack/react-query";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  byTestId,
  formHarnessCompanyMock,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  unmountPage,
} from "./helpers/form-harness";
import { loadLocale, t as catalogs, useI18n } from "../../client/src/lib/i18n";
import { DashboardHero } from "../../client/src/pages/dashboard/DashboardHero";
import { DashboardOverview } from "../../client/src/pages/dashboard/DashboardOverview";

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useDefaultCompany", () => formHarnessCompanyMock());
vi.mock("../../client/src/hooks/useCurrentUser", () => ({
  currentUserQueryKey: ["/api/auth/me"],
  useCurrentUser: () => ({ data: { disabledFeatures: [] }, isLoading: false }),
}));
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({
    subscription: null,
    usage: null,
    limits: null,
    tierName: "enterprise",
    isFreeTier: false,
    canAccess: () => true,
    getRequiredTier: () => "starter",
    isLoading: false,
  }),
}));

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
vi.setConfig({ testTimeout: 30_000 });

beforeAll(async () => {
  await loadLocale("en");
  await loadLocale("ar");
  Element.prototype.scrollIntoView ??= () => undefined;
  (globalThis as any).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  window.matchMedia ??= ((q: string) => ({
    matches: false,
    media: q,
    onchange: null,
    addListener() {},
    removeListener() {},
    addEventListener() {},
    removeEventListener() {},
    dispatchEvent: () => false,
  })) as any;
});

beforeEach(() => {
  resetHarness();
  useI18n.setState({ locale: "en" });
});

afterEach(async () => {
  onlineManager.setOnline(true);
  await unmountPage();
  useI18n.setState({ locale: "en" });
  vi.unstubAllGlobals();
  window.history.replaceState({}, "", "/");
});

const series = { series: [] as number[], delta: undefined };

const model = (locale: "en" | "ar") =>
  ({
    t: catalogs[locale],
    locale,
    companyName: "Synthetic Trading LLC",
    company: { baseCurrency: "AED" },
    periodChoice: { preset: "month" as const },
    setPeriodChoice: vi.fn(),
    stats: {
      asOf: "2026-03-15",
      period: { preset: "month", from: "2026-03-01", to: "2026-03-31", label: "This month" },
      cashPosition: 0,
      cashRunway: null,
      revenue: 0,
      expenses: 0,
      otherIncome: 0,
      outstanding: 0,
      outstandingPayables: 0,
      dpo: null,
      margin: null,
      prior: { margin: null },
      vat: { vatAccountBalance: 0 },
      corporateTax: { estimatedLiability: 0 },
      links: {},
    },
    statsLoading: false,
    recentInvoices: [],
    invoicesLoading: false,
    sparks: { revenue: series, expenses: series, profit: series },
    profit: 0,
  }) as any;

describe("T-839 dashboard period placement", () => {
  it("renders the period selector above the Performance heading and adds the Position today caption", async () => {
    await renderPage(DashboardOverview, { m: model("en") });

    const selector = byTestId("dashboard-period-selector");
    const performanceHeading = document.getElementById("dashboard-kpi-heading");
    expect(selector).not.toBeNull();
    expect(performanceHeading).not.toBeNull();
    expect(
      selector!.compareDocumentPosition(performanceHeading!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();

    const positionHeading = document.getElementById("dashboard-position-heading");
    const positionCaption = byTestId("dashboard-position-asof");
    expect(positionHeading).not.toBeNull();
    expect(positionHeading!.textContent).toBe("Position today");
    expect(positionCaption).not.toBeNull();
    expect(positionCaption!.textContent).toBe("As of today");
    expect(
      positionHeading!.compareDocumentPosition(positionCaption!) & Node.DOCUMENT_POSITION_FOLLOWING
    ).toBeTruthy();
  });

  it("no longer renders the period selector in DashboardHero", async () => {
    await renderPage(DashboardHero, { m: model("en") });

    expect(byTestId("dashboard-hero-panel")).not.toBeNull();
    expect(byTestId("dashboard-period-selector")).toBeNull();
  });
});
