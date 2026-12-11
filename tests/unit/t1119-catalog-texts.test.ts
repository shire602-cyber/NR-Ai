import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";

const read = (l: string, f: string): Record<string, string> =>
  JSON.parse(readFileSync(`client/src/locales/${l}/${f}.json`, "utf8"));

describe("[T-1119] launch wording is in both languages", () => {
  const cases: Array<[string, string, string, string]> = [
    ["pages", "pages.subscriptionCancelStripe", "use Manage billing", "إدارة الفوترة"],
    ["pages", "pages.contactsDeleteOneBody", "customer portal access", "بوابة العملاء"],
    ["components", "components.vwCreateFromReturns", "Returns tab", "تبويب الإقرارات"],
    ["purchases", "purchases.claimApprovePostsNote", "can't be undone", "لا يمكن التراجع"],
    ["purchases", "purchases.claimPaidPostsNote", "can't be undone", "لا يمكن التراجع"],
    ["importWizard", "importWizard.openingCommitNote", "journal entry", "قيد يومية"],
    ["yearEndClose", "yearEndClose.hardClose", "contact support", "تواصل مع الدعم"],
    ["serverErrors", "serverErrors.FISCAL_YEAR_HARD_CLOSED", "contact support", "تواصل مع الدعم"],
    ["compliance", "compliance.autopilotAdjustHint", "can't be added here yet", "هنا حاليًا"],
    ["compliance", "compliance.autopilotNoPeriods", "Add your TRN", "رقمك الضريبي"],
    ["compliance", "compliance.notApplicableHint", "can't be restored", "لا يمكن استعادته"],
    ["hr", "hr.archiveConfirmBody", "can't be viewed or restored", "لا يمكن عرض"],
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
