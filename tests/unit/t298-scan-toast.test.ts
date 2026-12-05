/** T-298: the GL scan toast says how many lines wait for the next scan, from the catalogs. */
import { describe, expect, it } from "vitest";
import en from "../../client/src/locales/en/assistant.json";
import ar from "../../client/src/locales/ar/assistant.json";
import { scanToastText } from "../../client/src/pages/assistant/model";

const fmt = (template: string, values: Record<string, number>) =>
  template.replace(/\{(\w+)\}/g, (m, k: string) => (k in values ? String(values[k]) : m));
const tr = (cat: Record<string, string>) => (key: string) => cat[key];

describe("T-298 scan toast", () => {
  it("adds the localized remaining line only when lines remain", () => {
    const enCat = en as Record<string, string>;
    const arCat = ar as Record<string, string>;
    expect(scanToastText({ classified: 3, remaining: 0 }, tr(enCat), fmt)).toBe(
      "3 bank lines have a suggested category."
    );
    expect(scanToastText({ classified: 3, remaining: 12 }, tr(enCat), fmt)).toContain(
      "12 more lines will be classified on the next scan."
    );
    const arText = scanToastText({ classified: 3, remaining: 12 }, tr(arCat), fmt);
    expect(arText).toContain("12");
    expect(arText).toContain("الفحص التالي");
    expect(arText).not.toMatch(/[A-Za-z]/);
  });

  it("T-537 says AI is off instead of reporting zero categorised", () => {
    const enCat = en as Record<string, string>;
    const arCat = ar as Record<string, string>;
    const scan = { scanned: 7, classified: 0, remaining: 0, aiAvailable: false };
    expect(scanToastText(scan, tr(enCat), fmt)).toBe(
      "AI is not switched on. 7 lines are waiting for you to categorise them by hand."
    );
    const arText = scanToastText(scan, tr(arCat), fmt);
    expect(arText).toContain("7");
    expect(arText).toContain("غير مفعّل");
    expect(arText).not.toMatch(/[A-Za-z]/);
    expect(scanToastText({ ...scan, aiAvailable: true }, tr(enCat), fmt)).toBe(
      "0 bank lines have a suggested category."
    );
  });

  it("T-537 AI off with rule matches counts only the lines left for hand", () => {
    const enCat = en as Record<string, string>;
    const scan = { scanned: 7, classified: 3, remaining: 0, aiAvailable: false };
    expect(scanToastText(scan, tr(enCat), fmt)).toBe(
      "3 bank lines have a suggested category. AI is not switched on. 4 lines are waiting for you to categorise them by hand."
    );
  });
});
