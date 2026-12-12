import { describe, expect, it } from "vitest";
import enCat from "../../client/src/locales/en/importWizard.json";
import arCat from "../../client/src/locales/ar/importWizard.json";
import { issueText } from "../../client/src/pages/import-wizard/issues";
import { MARKETING_BRAND } from "../../shared/marketing-brand";

describe("[T-1119] fixed-asset opening balance wording", () => {
  const message =
    "Property, plant and equipment in the trial balance must equal the opening balances of your fixed-asset register (1500: trial balance 100.00, register 0.00; 1510: trial balance 5.00, register 0.00). Import the asset register first (Fixed assets, import).";
  const issue = { row: null, level: "error", code: "V_PPE_WITHOUT_REGISTER", message } as never;
  it("names the accounts and support, not an asset import, in English", () => {
    const text = issueText(issue, "en", enCat as never);
    expect(text).toContain("accounts 1500, 1510");
    expect(text).toContain("can't import assets yet");
    expect(text).toContain(MARKETING_BRAND.supportEmail);
    expect(text).not.toContain("Import the asset register first");
  });
  it("does the same in Arabic", () => {
    const text = issueText(issue, "ar", arCat as never);
    expect(text).toContain("1500");
    expect(text).toContain("1510");
    expect(text).toContain("ولا يمكن استيراد الأصول من هذه الشاشة حاليًا");
    expect(text).toContain(MARKETING_BRAND.supportEmail);
  });
  it("falls back to the same sentence without accounts, never the server text", () => {
    const bare = {
      row: null,
      level: "error",
      code: "V_PPE_WITHOUT_REGISTER",
      message: "x",
    } as never;
    const en = issueText(bare, "en", enCat as never);
    expect(en).toContain("can't import assets yet");
    expect(en).not.toContain("accounts");
    const ar = issueText(bare, "ar", arCat as never);
    expect(ar).toContain("ولا يمكن استيراد الأصول من هذه الشاشة حاليًا");
  });
});
