import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { reportCatalog } from "../../client/src/lib/reportCatalog";
import { ReportBasisCaption } from "../../client/src/pages/reports/ReportBasisCaption";

describe("ReportBasisCaption", () => {
  const previous = useI18n.getState().locale;
  afterEach(() => useI18n.getState().setLocale(previous));

  for (const locale of ["en", "ar"] as const) {
    it(`captions every non-ledger catalog report and no ledger report (${locale})`, async () => {
      await loadLocale(locale);
      useI18n.getState().setLocale(locale);
      const seen = new Set<string>();
      for (const report of reportCatalog) {
        const html = renderToStaticMarkup(
          createElement(ReportBasisCaption, { reportId: report.id })
        );
        if (report.dataBasis === "ledger") {
          expect(html, report.id).toBe("");
          continue;
        }
        expect(html, report.id).toContain('data-testid="report-basis-caption"');
        expect(html, report.id).not.toContain("reportCenter.basisCaption");
        seen.add(html.replace(/data-report-id="[^"]*"/, ""));
      }
      // documents and snapshot/proxy reports get different wording
      expect(seen.size).toBe(2);
    });
  }

  it("treats an unknown report id as a snapshot/proxy", () => {
    expect(renderToStaticMarkup(createElement(ReportBasisCaption, { reportId: "nope" }))).toContain(
      "report-basis-caption"
    );
  });
});
