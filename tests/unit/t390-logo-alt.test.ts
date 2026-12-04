import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const read = (p: string) => readFileSync(new URL(`../../${p}`, import.meta.url), "utf8");
const pages = (lang: string): Record<string, string> =>
  JSON.parse(read(`client/src/locales/${lang}/pages.json`));

describe("T-390 company logo preview alt text", () => {
  it("has an English and an Arabic catalog value", () => {
    expect(pages("en")["pages.companyLogoPreview"]).toBe("Company logo preview");
    expect(pages("ar")["pages.companyLogoPreview"]).toBe("معاينة شعار الشركة");
  });

  it("is used by CompanySettings instead of a literal English alt", () => {
    // Source inspection: rendering the whole settings page just to read one img alt is not worth it.
    const src = read("client/src/pages/CompanySettings.tsx");
    expect(src).toContain('alt={tr["pages.companyLogoPreview"]}');
    expect(src).not.toContain('alt="Logo preview"');
  });
});
