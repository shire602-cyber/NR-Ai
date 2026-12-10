// @vitest-environment jsdom
import { act, createElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { TrialState } from "../../shared/trial";
import type { ChosenPlan } from "../../client/src/hooks/useSubscription";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import {
  byTestId,
  flush,
  formHarnessQueryClientMock,
  renderPage,
  resetHarness,
  unmountPage,
} from "./helpers/form-harness";

const subState = vi.hoisted(() => ({
  current: {
    trial: null as TrialState | null,
    chosenPlan: null as ChosenPlan | null,
    activationRequestedAt: null as string | null,
    subscription: undefined as { status?: string } | undefined,
  },
}));

vi.mock("../../client/src/lib/queryClient", () => formHarnessQueryClientMock());
vi.mock("../../client/src/hooks/useSubscription", () => ({
  useSubscription: () => subState.current,
}));

const ENDED_TRIAL: TrialState = {
  days: 14,
  startedAt: "2026-10-01T00:00:00.000Z",
  endsAt: "2026-10-15T00:00:00.000Z",
  daysLeft: 0,
  ended: true,
};

const CHOSEN_PLAN: ChosenPlan = {
  planId: "professional",
  billingCycle: "monthly",
  source: "signup_picked",
  chosenAt: "2026-10-05T08:00:00.000Z",
  price: 119,
};

afterEach(async () => {
  await unmountPage();
  vi.unstubAllGlobals();
  resetHarness();
});

async function renderBanner(options: {
  locale: "en" | "ar";
  chosenPlan: ChosenPlan | null;
  status?: string;
}): Promise<string> {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
  );
  subState.current = {
    trial: ENDED_TRIAL,
    chosenPlan: options.chosenPlan,
    activationRequestedAt: null,
    subscription: options.status === undefined ? undefined : { status: options.status },
  };
  await loadLocale(options.locale);
  await act(async () => {
    useI18n.getState().setLocale(options.locale);
  });
  const { TrialBanner } = await import("../../client/src/components/TrialBanner");
  await renderPage(() => createElement(TrialBanner, { trial: ENDED_TRIAL }));
  await flush();
  const banner = byTestId("trial-banner");
  if (!banner) throw new Error("trial-banner did not render");
  return (banner.textContent ?? "").replace(/\s+/g, " ").trim();
}

describe("TrialBanner lapsed paid plan copy (en)", () => {
  it("tells a cancelled customer with no chosen plan that their plan ended without mentioning trial", async () => {
    const text = await renderBanner({ locale: "en", chosenPlan: null, status: "canceled" });
    expect(text).toContain("plan has ended");
    expect(text).not.toMatch(/trial/i);
  });

  it("tells a cancelled customer with a chosen plan to activate that plan without mentioning trial", async () => {
    const text = await renderBanner({
      locale: "en",
      chosenPlan: CHOSEN_PLAN,
      status: "canceled",
    });
    expect(text).toContain("plan has ended");
    expect(text).toContain("Professional");
    expect(text).not.toMatch(/trial/i);
  });

  it.each(["trialing", undefined] as const)(
    "keeps trial-ended copy when subscription status is %s",
    async (status) => {
      const text = await renderBanner({ locale: "en", chosenPlan: null, status });
      expect(text).toContain("trial has ended");
    }
  );
});

describe("TrialBanner lapsed paid plan copy (ar)", () => {
  it("tells a cancelled customer with no chosen plan that their plan ended without mentioning trial", async () => {
    const text = await renderBanner({ locale: "ar", chosenPlan: null, status: "canceled" });
    expect(text).toContain("انتهت خطتك");
    expect(text).not.toContain("تجربة");
    expect(text).not.toContain("تجربتك");
    expect(text).not.toContain("تجريبية");
  });

  it("tells a cancelled customer with a chosen plan to activate that plan without mentioning trial", async () => {
    const text = await renderBanner({
      locale: "ar",
      chosenPlan: CHOSEN_PLAN,
      status: "canceled",
    });
    expect(text).toContain("انتهت خطتك");
    expect(text).toContain("الخطة الاحترافية");
    expect(text).not.toContain("تجربة");
    expect(text).not.toContain("تجربتك");
    expect(text).not.toContain("تجريبية");
  });

  it.each(["trialing", undefined] as const)(
    "keeps trial-ended copy when subscription status is %s",
    async (status) => {
      const text = await renderBanner({ locale: "ar", chosenPlan: null, status });
      expect(text).toContain("انتهت تجربتك");
    }
  );
});
