// @vitest-environment jsdom
/**
 * T-760: a view-only client link shows the workpaper read-only note; other levels (and a company
 * route response with no level) show nothing.
 */
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeAll, describe, expect, it } from "vitest";
import { VatWorkpaperReadOnlyNote } from "../../client/src/components/vat/VatWorkpaperReadOnlyNote";
import { isWorkpaperReadOnly } from "../../client/src/lib/vat-workpaper-access";
import { loadLocale } from "../../client/src/lib/i18n";

describe("T-760 read-only workpaper note", () => {
  beforeAll(async () => {
    await loadLocale("en");
  });

  it("treats only the view level as read-only", () => {
    expect(isWorkpaperReadOnly("view")).toBe(true);
    expect(isWorkpaperReadOnly("bookkeeping")).toBe(false);
    expect(isWorkpaperReadOnly("full")).toBe(false);
    expect(isWorkpaperReadOnly(null)).toBe(false);
    expect(isWorkpaperReadOnly(undefined)).toBe(false);
  });

  it("renders the note for a view link and nothing otherwise", () => {
    const view = renderToStaticMarkup(
      createElement(VatWorkpaperReadOnlyNote, { accessLevel: "view" })
    );
    expect(view).toContain('data-testid="vat-workpaper-read-only-note"');
    expect(view).toContain("view-only access");
    for (const level of ["bookkeeping", "full", null, undefined]) {
      expect(
        renderToStaticMarkup(createElement(VatWorkpaperReadOnlyNote, { accessLevel: level }))
      ).toBe("");
    }
  });
});
