import { describe, expect, it } from "vitest";
import { isLapsedPlan } from "../../client/src/lib/plan-state";
import enComponentsJson from "../../client/src/locales/en/components.json";
import arComponentsJson from "../../client/src/locales/ar/components.json";
import enPagesJson from "../../client/src/locales/en/pages.json";
import arPagesJson from "../../client/src/locales/ar/pages.json";

const enComponents = enComponentsJson as Record<string, string>;
const arComponents = arComponentsJson as Record<string, string>;
const enPages = enPagesJson as Record<string, string>;
const arPages = arPagesJson as Record<string, string>;

describe("isLapsedPlan", () => {
  it("returns true for canceled statuses regardless of case or surrounding whitespace", () => {
    expect(isLapsedPlan("canceled")).toBe(true);
    expect(isLapsedPlan(" Canceled ")).toBe(true);
  });

  it("returns false for non-canceled or missing statuses", () => {
    expect(isLapsedPlan("active")).toBe(false);
    expect(isLapsedPlan("trialing")).toBe(false);
    expect(isLapsedPlan("past_due")).toBe(false);
    expect(isLapsedPlan(null)).toBe(false);
    expect(isLapsedPlan(undefined)).toBe(false);
  });
});

describe("plan-lapsed locale copy", () => {
  const catalogEntries: Array<{
    key: string;
    en: Record<string, string>;
    ar: Record<string, string>;
  }> = [
    { key: "components.planLockPlanEndedTitle", en: enComponents, ar: arComponents },
    { key: "pages.subscriptionPlanEnded", en: enPages, ar: arPages },
    { key: "pages.subscriptionNoChoicePlanEnded", en: enPages, ar: arPages },
  ];

  it("defines non-empty and distinct en and ar values for each new key", () => {
    for (const { key, en, ar } of catalogEntries) {
      expect(typeof en[key]).toBe("string");
      expect(typeof ar[key]).toBe("string");
      expect(en[key].trim().length).toBeGreaterThan(0);
      expect(ar[key].trim().length).toBeGreaterThan(0);
      expect(en[key]).not.toBe(ar[key]);
    }
  });

  it("distinguishes planLockPlanEndedTitle from planLockTrialEndedTitle in both languages", () => {
    expect(enComponents["components.planLockPlanEndedTitle"]).not.toBe(
      enComponents["components.planLockTrialEndedTitle"]
    );
    expect(arComponents["components.planLockPlanEndedTitle"]).not.toBe(
      arComponents["components.planLockTrialEndedTitle"]
    );
  });
});
