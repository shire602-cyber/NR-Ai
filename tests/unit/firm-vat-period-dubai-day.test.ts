// @vitest-environment jsdom
// Follow-up to #280: the firm "VAT period to file" follows the Dubai day and the server's own
// period grid; the Health deadline badge says "Due today" on the due day; one shared daysUntil.
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import enFirmOps from "../../client/src/locales/en/firmOps.json";
import arFirmOps from "../../client/src/locales/ar/firmOps.json";
import { currentVatPeriodForCompany } from "../../server/services/firm-clients.service";
import { daysUntil } from "../../server/utils/date";
import { daysUntil as routeDaysUntil } from "../../server/routes/firm/shared";

let mockLocale: "en" | "ar" = "en";
vi.mock("../../client/src/lib/i18n", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../client/src/lib/i18n")>();
  const en = (await import("../../client/src/locales/en/firmOps.json")).default;
  const ar = (await import("../../client/src/locales/ar/firmOps.json")).default;
  return {
    ...actual,
    useTranslation: () => ({
      t: (mockLocale === "ar" ? ar : en) as Record<string, string>,
      locale: mockLocale,
    }),
  };
});

const iso = (d: Date) => d.toISOString().slice(0, 10);
const win = (now: string, start: number, freq: string) => {
  const w = currentVatPeriodForCompany(new Date(now), start, freq);
  return [iso(w.periodStart), iso(w.periodEnd), iso(w.dueDate)];
};

describe("currentVatPeriodForCompany on the Dubai day", () => {
  it("from 04:00 Dubai on the last day, a quarterly calendar company is on the next period", () => {
    // 31 Mar 10:00Z = 14:00 Dubai: Q1 is still open, so Q4 2025 is the one to file.
    expect(win("2026-03-31T10:00:00Z", 1, "quarterly")).toEqual([
      "2025-10-01",
      "2025-12-31",
      "2026-01-28",
    ]);
    // 31 Mar 21:00Z = 1 Apr Dubai: Q2 is open, Q1 is the one to file.
    expect(win("2026-03-31T21:00:00Z", 1, "quarterly")).toEqual([
      "2026-01-01",
      "2026-03-31",
      "2026-04-28",
    ]);
    // 31 Mar 20:00Z = 00:00 on 1 Apr Dubai.
    expect(win("2026-03-31T20:00:00Z", 1, "quarterly")[1]).toBe("2026-03-31");
    // 31 Mar 19:59Z = 23:59 on 31 Mar Dubai: still Q1.
    expect(win("2026-03-31T19:59:00Z", 1, "quarterly")[1]).toBe("2025-12-31");
  });

  it("handles a staggered start month (Feb: Feb-Apr)", () => {
    expect(win("2026-04-30T10:00:00Z", 2, "quarterly")).toEqual([
      "2025-11-01",
      "2026-01-31",
      "2026-02-28",
    ]);
    expect(win("2026-04-30T20:30:00Z", 2, "quarterly")).toEqual([
      "2026-02-01",
      "2026-04-30",
      "2026-05-28",
    ]);
  });

  it("handles a monthly filer", () => {
    expect(win("2026-03-31T10:00:00Z", 1, "monthly")).toEqual([
      "2026-02-01",
      "2026-02-28",
      "2026-03-28",
    ]);
    expect(win("2026-03-31T21:00:00Z", 1, "monthly")).toEqual([
      "2026-03-01",
      "2026-03-31",
      "2026-04-28",
    ]);
  });
});

describe("shared daysUntil", () => {
  it("counts whole Dubai days, due today is 0", () => {
    const now = new Date("2026-03-30T21:00:00Z"); // 31 Mar Dubai
    expect(daysUntil("2026-03-31", now)).toBe(0);
    expect(daysUntil(new Date("2026-04-28T00:00:00Z"), now)).toBe(28);
    expect(daysUntil("2026-03-30", now)).toBe(-1);
    expect(daysUntil(null, now)).toBeNull();
    expect(daysUntil("not a date", now)).toBeNull();
    expect(routeDaysUntil).toBe(daysUntil);
  });
});

describe("FirmDeadlines DeadlineBadge", () => {
  afterEach(() => {
    mockLocale = "en";
  });

  it("says Due today for 0 days, in English and Arabic, and keeps Due in N otherwise", async () => {
    const { DeadlineBadge } = await import("../../client/src/components/firm/FirmDeadlines");
    const html = (status: "due-soon" | "upcoming" | "overdue", n: number) =>
      renderToStaticMarkup(createElement(DeadlineBadge, { status, daysTilDue: n }));
    expect(html("due-soon", 0)).toContain(enFirmOps["firmOps.healthDueToday"]);
    expect(html("due-soon", 0)).not.toContain("0d");
    expect(html("upcoming", 0)).toContain("Due today");
    expect(html("due-soon", 3)).toContain("Due in 3d");
    mockLocale = "ar";
    expect(html("due-soon", 0)).toContain(arFirmOps["firmOps.healthDueToday"]);
    expect(html("due-soon", 0)).not.toContain(arFirmOps["firmOps.healthDueInDays"].split("{n}")[0]);
  }, 60_000);
});
