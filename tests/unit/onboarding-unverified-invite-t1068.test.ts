// @vitest-environment jsdom
/**
 * T-1068: a new owner who has not verified their email yet and names an accountant in step 2 is
 * not stopped by the invitation gate. Progress is saved, step 3 opens, and a note says the
 * invitation was not sent (never that it will be sent automatically).
 */
import { act } from "react";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import {
  apiCalls,
  byTestId,
  click,
  flushUntil,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  setFixtures,
  unmountPage,
} from "./helpers/form-harness";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const invite = vi.hoisted(() => ({ code: "EMAIL_VERIFICATION_REQUIRED_FIRST" as string }));

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/components/ActiveCompanyProvider", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  useActiveCompany: () => ({
    company: {
      id: "c1",
      name: "Synthetic Trading LLC",
      emirate: "dubai",
      locale: "en",
      companyType: "customer",
      myRole: "owner",
      fiscalYearStartMonth: 1,
    },
    isLoading: false,
  }),
}));
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => ({ chosenPlan: null, planState: "trial" }),
}));
vi.mock("../../client/src/hooks/useDefaultCompany", () => ({
  useDefaultCompany: () => ({ companyId: "c1", companies: [] }),
}));
vi.mock("../../client/src/pages/onboarding/invite", async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  sendTeamInvite: vi.fn(async () => {
    throw Object.assign(new Error("refused"), { status: 403, body: { code: invite.code } });
  }),
}));

beforeAll(async () => {
  for (const name of ["IntersectionObserver", "ResizeObserver"] as const) {
    (globalThis as Record<string, unknown>)[name] ??= class {
      observe() {}
      unobserve() {}
      disconnect() {}
      takeRecords() {
        return [];
      }
    };
  }
  if (!HTMLElement.prototype.scrollIntoView) HTMLElement.prototype.scrollIntoView = () => {};
  const { loadLocale } = await import("../../client/src/lib/i18n");
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

beforeEach(() => {
  resetHarness();
  invite.code = "EMAIL_VERIFICATION_REQUIRED_FIRST";
  setFixtures({
    "/api/onboarding/coa-templates": [],
    "/api/companies/c1/onboarding/progress": {
      companyId: "c1",
      step: "starting-point",
      firstTask: null,
      startingPoint: null,
      industry: "general",
      cutoverDate: null,
      dismissedGettingStarted: false,
      updatedAt: null,
    },
  });
});

afterEach(async () => {
  await unmountPage();
});

async function nameAccountant(locale: "en" | "ar") {
  const { useI18n } = await import("../../client/src/lib/i18n");
  act(() => useI18n.getState().setLocale(locale));
  const { CustomerOnboarding } =
    await import("../../client/src/pages/onboarding/CustomerOnboarding");
  await renderPage(CustomerOnboarding);
  await flushUntil(() => !!byTestId("onboarding-starting-point"));
  await click(byTestId("onboarding-start-accountant"));
  await flushUntil(() => !!byTestId("onboarding-accountant-email"));
  const input = byTestId("onboarding-accountant-email") as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
      input,
      "accountant@example.test"
    );
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
  await click(byTestId("onboarding-next"));
}

describe.each(["en", "ar"] as const)(
  "[T-1068] unverified owner invites an accountant (%s)",
  (locale) => {
    it("saves progress, opens step 3 and says the invitation was not sent", async () => {
      await nameAccountant(locale);
      await flushUntil(() => !!byTestId("onboarding-task-invoice"));
      const note = byTestId("onboarding-invite-held");
      expect(note).not.toBeNull();
      const text = note!.textContent ?? "";
      expect(text.length).toBeGreaterThan(20);
      if (locale === "ar") expect(text).toMatch(/[\u0600-\u06FF]/);
      else expect(text).toMatch(/was not sent/i);
      expect(text).not.toMatch(/automatically|will be sent|سيتم إرسال/i);
      const saved = apiCalls("PUT").find(
        (c) =>
          c.url === "/api/companies/c1/onboarding/progress" &&
          (c.body as Record<string, unknown>)?.startingPoint !== undefined
      );
      expect(saved?.body).toMatchObject({ startingPoint: "accountant" });
    });

    it("any other invitation error still stops on step 2", async () => {
      invite.code = "SOMETHING_ELSE";
      await nameAccountant(locale);
      await flushUntil(() => !!document.querySelector('[role="alert"]'));
      expect(byTestId("onboarding-invite-held")).toBeNull();
      expect(byTestId("onboarding-task-invoice")).toBeNull();
    });
  }
);
