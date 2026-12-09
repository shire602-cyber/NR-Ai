// @vitest-environment jsdom
/**
 * T-978: step 2 of customer onboarding merges the two migration cards ("Moving from another system
 * or Excel" and "Enter opening balances") into a single card with a follow-up radio group.
 */
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiCalls,
  byTestId,
  click,
  flushUntil,
  formHarnessQueryClientMock,
  pickDate,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const active = vi.hoisted(() => ({ company: undefined as Record<string, unknown> | undefined }));
const nav = vi.hoisted(() => ({ setLocation: vi.fn() }));

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/components/ActiveCompanyProvider", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useActiveCompany: () => ({ company: active.company, isLoading: false }),
}));
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({ chosenPlan: null, planState: "trial" }),
}));
vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c1", companies: [] }),
}));
vi.mock("wouter", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useLocation: () => ["/onboarding", nav.setLocation],
}));

const BASE_COMPANY = {
  id: "c1",
  name: "Synthetic Trading LLC",
  emirate: "dubai",
  locale: "en",
  companyType: "customer",
  myRole: "owner",
  fiscalYearStartMonth: 1,
};

const BASE_PROGRESS = {
  companyId: "c1",
  step: "starting-point",
  firstTask: null,
  startingPoint: null,
  industry: "general",
  cutoverDate: null,
  dismissedGettingStarted: false,
  updatedAt: null,
};

beforeAll(async () => {
  (globalThis as { IntersectionObserver?: unknown }).IntersectionObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
    takeRecords() {
      return [];
    }
  };
  (globalThis as { ResizeObserver?: unknown }).ResizeObserver ??= class {
    observe() {}
    unobserve() {}
    disconnect() {}
  };
  if (!HTMLElement.prototype.scrollIntoView) {
    HTMLElement.prototype.scrollIntoView = () => {};
  }
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(async () => {
  resetHarness();
  nav.setLocation.mockClear();
  active.company = { ...BASE_COMPANY };
  setFixtures({
    "/api/onboarding/coa-templates": [],
    "/api/companies/c1/onboarding/progress": { ...BASE_PROGRESS },
  });
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale("en"));
});

afterEach(async () => {
  await unmountPage();
});

async function renderStep2(
  locale: "en" | "ar" = "en",
  progressOverrides: Record<string, unknown> = {}
) {
  setFixtures({
    "/api/onboarding/coa-templates": [],
    "/api/companies/c1/onboarding/progress": { ...BASE_PROGRESS, ...progressOverrides },
  });
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale(locale));
  const { CustomerOnboarding } =
    await import("../../client/src/pages/onboarding/CustomerOnboarding");
  await renderPage(CustomerOnboarding);
  await flushUntil(() => !!byTestId("onboarding-starting-point"));
}

describe.each(["en", "ar"] as const)("[T-978] onboarding migration card (%s)", (locale) => {
  it("shows one moving card and no separate opening-balances card", async () => {
    await renderStep2(locale);
    expect(document.querySelectorAll('[data-testid="onboarding-start-migrating"]')).toHaveLength(1);
    expect(byTestId("onboarding-start-opening-balances")).toBeNull();
    expect(byTestId("onboarding-start-fresh")).not.toBeNull();
    expect(byTestId("onboarding-start-accountant")).not.toBeNull();
    expect(byTestId("onboarding-moving-choice")).toBeNull();
  });

  it("reveals the follow-up radio group with balances and later choices when clicked", async () => {
    await renderStep2(locale);
    await click(byTestId("onboarding-start-migrating"));

    const group = byTestId("onboarding-moving-choice");
    expect(group).not.toBeNull();
    expect(group?.getAttribute("role")).toBe("radiogroup");
    expect(byTestId("onboarding-moving-balances")).not.toBeNull();
    expect(byTestId("onboarding-moving-later")).not.toBeNull();
    expect(byTestId("onboarding-moving-later")?.getAttribute("aria-checked")).toBe("true");
    expect(byTestId("onboarding-moving-balances")?.getAttribute("aria-checked")).toBe("false");
    expect(byTestId("onboarding-cutover")).toBeNull();
    expect(byTestId("onboarding-go-live")).toBeNull();

    // Selecting "Enter opening balances" reveals the cut-over date picker and keeps the card active.
    await click(byTestId("onboarding-moving-balances"));
    expect(byTestId("onboarding-moving-balances")?.getAttribute("aria-checked")).toBe("true");
    expect(byTestId("onboarding-start-migrating")?.getAttribute("aria-checked")).toBe("true");
    expect(byTestId("onboarding-cutover")).not.toBeNull();

    // Clicking the parent card again keeps the already-selected opening-balances choice.
    await click(byTestId("onboarding-start-migrating"));
    expect(byTestId("onboarding-moving-balances")?.getAttribute("aria-checked")).toBe("true");
    expect(byTestId("onboarding-cutover")).not.toBeNull();
  });
});

describe("[T-978] onboarding migration card submit paths", () => {
  it("completes onboarding and navigates to openingBalancesHref for opening-balances", async () => {
    const { openingBalancesHref } = await import("../../client/src/pages/onboarding/first-task");
    await renderStep2("en");
    await click(byTestId("onboarding-start-migrating"));
    await click(byTestId("onboarding-moving-balances"));
    expect(byTestId("onboarding-cutover")).not.toBeNull();

    const now = new Date();
    const month = String(now.getMonth() + 1).padStart(2, "0");
    const expectedCutover = `${now.getFullYear()}-${month}-15`;
    await pickDate(byTestId("onboarding-cutover"), 15);
    await click(byTestId("onboarding-next"));
    await flushUntil(() => nav.setLocation.mock.calls.length > 0);

    const progressPut = apiCalls("PUT").find(
      (c) =>
        c.url === "/api/companies/c1/onboarding/progress" &&
        (c.body as Record<string, unknown>)?.startingPoint !== undefined
    );
    expect(progressPut?.body).toEqual({
      startingPoint: "opening-balances",
      cutoverDate: expectedCutover,
    });
    const completePost = apiCalls("POST").find(
      (c) => c.url === "/api/companies/c1/onboarding/complete"
    );
    expect(completePost).toBeDefined();
    expect(nav.setLocation).toHaveBeenCalledWith(openingBalancesHref(expectedCutover));
  });

  it("saves migrating with cutoverDate null and advances to step 3 for add-later", async () => {
    await renderStep2("en", { cutoverDate: "2026-01-15" });
    await click(byTestId("onboarding-start-migrating"));
    await click(byTestId("onboarding-moving-later"));

    expect(byTestId("onboarding-cutover")).toBeNull();
    expect(byTestId("onboarding-go-live")).toBeNull();

    await click(byTestId("onboarding-next"));
    await flushUntil(() => !!byTestId("onboarding-task-invoice"));

    const progressPut = apiCalls("PUT").find(
      (c) =>
        c.url === "/api/companies/c1/onboarding/progress" &&
        (c.body as Record<string, unknown>)?.startingPoint !== undefined
    );
    expect(progressPut?.body).toEqual({
      startingPoint: "migrating",
      cutoverDate: null,
    });
    expect(
      apiCalls("POST").find((c) => c.url === "/api/companies/c1/onboarding/complete")
    ).toBeUndefined();
    expect(byTestId("onboarding-first-task")).not.toBeNull();
    expect(byTestId("onboarding-task-invoice")).not.toBeNull();
    expect(byTestId("onboarding-task-bank")).not.toBeNull();
    expect(byTestId("onboarding-task-bill")).not.toBeNull();
    expect(byTestId("onboarding-task-explore")).not.toBeNull();
  });
});
