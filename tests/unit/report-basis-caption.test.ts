import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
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
        expect(html, report.id).not.toContain("reportCenter.");
        seen.add(html.replace(/data-report-id="[^"]*"/, ""));
      }
      // documents and snapshot/proxy reports get different wording
      expect(seen.size).toBe(2);
    });
  }

  it("renders nothing for an id that is not in the catalog", () => {
    expect(renderToStaticMarkup(createElement(ReportBasisCaption, { reportId: "nope" }))).toBe("");
  });

  // Source inspection on purpose: the tabs render inside a data-heavy page that cannot be mounted
  // here, so the only way to see which ids they pass is to read the JSX they are written in.
  it("only passes catalog report ids from the tab files", () => {
    const dir = join(__dirname, "../../client/src/pages/reports/tabs");
    const ids = new Set(reportCatalog.map((r) => r.id));
    let found = 0;
    for (const file of readdirSync(dir).filter((f) => f.endsWith(".tsx"))) {
      const src = readFileSync(join(dir, file), "utf8");
      for (const m of src.matchAll(/<ReportBasisCaption reportId="([^"]+)"/g)) {
        found++;
        expect(ids.has(m[1]), `${file}: ${m[1]}`).toBe(true);
      }
    }
    expect(found).toBeGreaterThan(0);
  });
});
