import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it } from "vitest";
import { loadLocale, useI18n } from "../../client/src/lib/i18n";
import { MinimalPageLoader } from "../../client/src/App";

describe("MinimalPageLoader", () => {
  const previous = useI18n.getState().locale;
  afterEach(() => useI18n.getState().setLocale(previous));

  for (const [locale, text] of [
    ["ar", "جارٍ التحميل…"],
    ["en", "Loading…"],
  ] as const) {
    it(`is a status region with an accessible name (${locale})`, async () => {
      await loadLocale(locale);
      useI18n.getState().setLocale(locale);
      const html = renderToStaticMarkup(createElement(MinimalPageLoader));
      expect(html).toContain('role="status"');
      expect(html).toContain('aria-busy="true"');
      expect(html).toContain(`<span class="sr-only">${text}</span>`);
      expect(html).toMatch(/<svg[^>]*aria-hidden="true"/);
    });
  }
});
