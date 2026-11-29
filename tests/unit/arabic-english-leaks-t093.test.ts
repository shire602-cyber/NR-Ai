import { beforeAll, describe, expect, it } from "vitest";
import { activityDescription, activitySentence } from "../../client/src/lib/activity-log-labels";
import { localizeFxWarning } from "../../client/src/lib/fx-warning-text";
import { loadLocale, t } from "../../client/src/lib/i18n";

beforeAll(async () => {
  await Promise.all([loadLocale("en"), loadLocale("ar")]);
});

const hasLatinWord = (value: string) => /[A-Za-z]{2,}/.test(value);
const ar = () => t.ar as Record<string, string>;

describe("T-093 audit action label in Arabic", () => {
  const log = {
    action: "company.einvoicing_appointment_scope",
    entityType: "company",
    entityId: "c1",
    description: "E-invoicing appointment scope changed",
  };

  it("renders the Arabic label with no English", () => {
    const sentence = activitySentence(ar(), log, "ar");
    expect(sentence).toMatch(/[؀-ۿ]/);
    expect(hasLatinWord(sentence)).toBe(false);
  });

  it("never pairs humanised English with an Arabic entity label for an unknown action", () => {
    const text = activityDescription(
      ar(),
      { action: "company.brand_new_unlabelled", entityType: "company" },
      "ar",
      { includeId: false }
    );
    expect(hasLatinWord(text)).toBe(false);
    expect(text).toMatch(/[؀-ۿ]/);
  });
});

describe("T-093 combined exchange-rate warning in Arabic", () => {
  const combined =
    "No closing rate for USD/AED; the spot rate was used. " +
    "Rate USD/AED is 10 days old (dated 2026-11-19); the proximity limit is 7 days.";

  it("translates both sentences", () => {
    const out = localizeFxWarning(combined, "ar", ar());
    expect(out).toContain("إقفال");
    expect(out).toContain("10");
    expect(out).toContain("2026-11-19");
    expect(out.replace(/USD\/AED/g, "")).not.toMatch(/[A-Za-z]{2,}/);
  });

  it("leaves English untouched", () => {
    expect(localizeFxWarning(combined, "en", t.en as Record<string, string>)).toBe(combined);
  });
});
