import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const read = (l: string, f: string): Record<string, string> =>
  JSON.parse(readFileSync(`client/src/locales/${l}/${f}.json`, "utf8"));

// Source-text test on purpose: it reads the catalog JSON files, because the Subscription,
// Expense claims and Compliance screens need a full app shell to render; the rendered result of
// each line was checked in the browser (EN and AR, 1280 and 390 px) for T-1119.
describe("[T-1119] launch wording is in both languages", () => {
  const cases: Array<[string, string, string, string]> = [
    ["pages", "pages.subscriptionCancelOwner", "company owner", "مالك الشركة"],
    ["pages", "pages.subscriptionCancelStripe", "use Manage billing", "إدارة الفوترة"],
    ["pages", "pages.contactsDeleteOneBody", "lose the link", "جهة الاتصال"],
    ["components", "components.vwCreateFromReturns", "Returns tab", "تبويب الإقرارات"],
    ["purchases", "purchases.claimApprovePostsNote", "Final approval posts", "الاعتماد النهائي"],
    ["purchases", "purchases.claimPaidPostsNote", "can't be undone", "لا يمكن التراجع"],
    ["importWizard", "importWizard.openingCommitNote", "journal entry", "قيد يومية"],
    ["yearEndClose", "yearEndClose.hardClose", "contact support", "تواصل مع الدعم"],
    ["serverErrors", "serverErrors.FISCAL_YEAR_HARD_CLOSED", "contact support", "تواصل مع الدعم"],
    ["compliance", "compliance.autopilotAdjustHint", "can't be added here yet", "هنا حاليًا"],
    ["compliance", "compliance.autopilotNoPeriods", "registration date", "تاريخ تسجيلك"],
    ["compliance", "compliance.notApplicableHint", "can't be restored", "لا يمكن استعادته"],
    ["hr", "hr.archiveConfirmBody", "can't be viewed or restored", "لا يمكن عرض"],
    ["launchProof", "launchProof.askIntro", "We save your period", "نحفظ الفترة"],
    ["launchProof", "launchProof.askSend", "Save request", "حفظ الطلب"],
    ["launchProof", "launchProof.askSavedBody", "Nothing was emailed", "لم يُرسل"],
  ];
  it.each(cases)("%s %s", (file, key, en, ar) => {
    expect(read("en", file)[key]).toContain(en);
    expect(read("ar", file)[key]).toContain(ar);
  });
  it("feedback statuses and reply labels are gone", () => {
    for (const l of ["en", "ar"]) {
      const keys = Object.keys(read(l, "settingsPages")).join(" ");
      expect(keys).not.toMatch(/feedbackStatus|feedbackReply/);
    }
  });
});
