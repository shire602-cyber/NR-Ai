import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { buildPackQueuedToast } from "../../client/src/pages/dashboard/packQueuedToast";
import { createCatalogText } from "../../client/src/lib/reportCatalogText";

const load = (locale: string, ns: string): Record<string, string> =>
  JSON.parse(readFileSync(join(process.cwd(), `client/src/locales/${locale}/${ns}.json`), "utf8"));
const catalog: Record<string, string> = JSON.parse(
  readFileSync(join(process.cwd(), "client/src/locales/ar-catalog/reportCatalog.json"), "utf8")
);
const en = { ...load("en", "shell"), ...load("en", "dashboard") };
const ar = { ...load("ar", "shell"), ...load("ar", "dashboard") };
const result = { subscription: { title: "Weekly owner pack", nextRunLabel: "Mon 9:00" } };

describe("dashboard report-pack queued toast", () => {
  it("keeps the English copy unchanged", () => {
    const toast = buildPackQueuedToast(en, createCatalogText(catalog, "en").cx, result);
    expect(toast).toEqual({
      title: "Report pack queued",
      description: "Weekly owner pack queued for Mon 9:00.",
    });
    const noRun = buildPackQueuedToast(en, (s) => s, { subscription: { title: "Pack" } });
    expect(noRun.description).toBe("Pack queued from Dashboard.");
  });

  it("renders Arabic with no English template words", () => {
    const toast = buildPackQueuedToast(ar, createCatalogText(catalog, "ar").cx, result);
    expect(toast.title).toBe("تمت إضافة حزمة التقارير إلى الطابور");
    expect(toast.description).toMatch(/^تمت إضافة .+ إلى الطابور في Mon 9:00\.$/);
    expect(toast.description).not.toMatch(/queued|from Dashboard/);
    const noRun = buildPackQueuedToast(ar, (s) => s, { subscription: { title: "X" } });
    expect(noRun.description).toBe("تمت إضافة X إلى الطابور من لوحة المعلومات.");
  });
});
