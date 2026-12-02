import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { ActivityCapNotice } from "../../client/src/pages/reports/ActivityCapNotice";
import { LedgerCapNotice } from "../../client/src/pages/reports/LedgerCapNotice";
import {
  ACTIVITY_LOG_REPORT_CAP,
  activityLogsCapped,
} from "../../client/src/pages/reports/model/activityLogCap";

describe("T-226 audit trail cap detection", () => {
  it("is capped once the response reaches the requested limit", () => {
    expect(activityLogsCapped(ACTIVITY_LOG_REPORT_CAP)).toBe(true);
    expect(activityLogsCapped(ACTIVITY_LOG_REPORT_CAP + 1)).toBe(true);
    expect(activityLogsCapped(ACTIVITY_LOG_REPORT_CAP - 1)).toBe(false);
    expect(activityLogsCapped(0)).toBe(false);
  });
});

describe("T-226 cap notices on the expense, account-transactions and audit-trail tabs", () => {
  const previous = useI18n.getState().locale;
  afterEach(() => useI18n.getState().setLocale(previous));

  for (const locale of ["en", "ar"] as const) {
    it(`shows the notice at the cap and hides it below it (${locale})`, async () => {
      await loadLocale(locale);
      useI18n.getState().setLocale(locale);

      // Audit trail: capped by row count.
      const audit = renderToStaticMarkup(
        createElement(ActivityCapNotice, { capped: activityLogsCapped(ACTIVITY_LOG_REPORT_CAP) })
      );
      expect(audit).toContain('data-testid="audit-cap-notice"');
      expect(audit).toContain(String(ACTIVITY_LOG_REPORT_CAP));
      expect(audit).not.toContain("reportCenter.activityCap");
      expect(
        renderToStaticMarkup(
          createElement(ActivityCapNotice, {
            capped: activityLogsCapped(ACTIVITY_LOG_REPORT_CAP - 1),
          })
        )
      ).toBe("");

      // Expense and account-transactions tabs: capped by the journal response.
      for (const testId of ["expenses-cap-notice", "ledger-cap-notice"]) {
        const shown = renderToStaticMarkup(
          createElement(LedgerCapNotice, { capped: true, testId })
        );
        expect(shown).toContain(`data-testid="${testId}"`);
        expect(shown).toContain("1000");
        expect(
          renderToStaticMarkup(createElement(LedgerCapNotice, { capped: false, testId }))
        ).toBe("");
      }
    });
  }
});
