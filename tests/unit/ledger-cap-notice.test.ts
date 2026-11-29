import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { LedgerCapNotice } from "../../client/src/pages/reports/LedgerCapNotice";
import { fetchJournalPage } from "../../client/src/pages/reports/model/journalPage";

const fakeRequest = (headers: Record<string, string>, body: unknown = [{ id: "e1" }]) =>
  (async (_m: string, _u: string, _d: unknown, _h: unknown, options?: any) => {
    options?.onResponseHeaders?.(new Headers(headers));
    return body;
  }) as any;

describe("journal report page cap detection", () => {
  it("flags hasMore when the response carries X-Next-Cursor", async () => {
    const page = await fetchJournalPage(fakeRequest({ "X-Next-Cursor": "abc" }), "/j");
    expect(page.hasMore).toBe(true);
    expect(page.entries).toHaveLength(1);
  });
  it("does not flag hasMore without the header", async () => {
    expect((await fetchJournalPage(fakeRequest({}), "/j")).hasMore).toBe(false);
  });
});

describe("LedgerCapNotice", () => {
  const previous = useI18n.getState().locale;
  afterEach(() => useI18n.getState().setLocale(previous));

  for (const locale of ["en", "ar"] as const) {
    it(`shows the notice when capped and hides it otherwise (${locale})`, async () => {
      await loadLocale(locale);
      useI18n.getState().setLocale(locale);
      const shown = renderToStaticMarkup(createElement(LedgerCapNotice, { capped: true }));
      expect(shown).toContain('data-testid="ledger-cap-notice"');
      expect(shown).toContain("1000");
      expect(shown).not.toContain("reportCenter.ledgerCap");
      const kpi = renderToStaticMarkup(
        createElement(LedgerCapNotice, { capped: true, compact: true })
      );
      expect(kpi).toContain("1000");
      expect(renderToStaticMarkup(createElement(LedgerCapNotice, { capped: false }))).toBe("");
      expect(
        renderToStaticMarkup(createElement(LedgerCapNotice, { capped: false, compact: true }))
      ).toBe("");
    });
  }
});
