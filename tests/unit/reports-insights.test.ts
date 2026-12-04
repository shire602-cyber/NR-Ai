/**
 * WP-D (spec 3.11): Reports > Insights replaces /analytics, /advanced-analytics and
 * /advanced-reports. Behaviour of the routing, period and delta helpers the views share.
 */
import { describe, expect, it } from "vitest";
import {
  COMPARISON_METRIC_KEYS,
  analyticsRedirectTarget,
  comparisonDelta,
  insightsViewFromSearch,
  periodWindow,
  reportsModeFromSearch,
  todayIso,
  trailingYearStart,
} from "../../client/src/pages/reports/insights/model";
import { buildComparisonRanges } from "../../client/src/pages/reports/model/reportComparisons";
import en from "../../client/src/locales/en/analytics.json";
import ar from "../../client/src/locales/ar/analytics.json";

describe("legacy analytics routes forward to Insights", () => {
  it("maps every old view and tab to an Insights view", () => {
    expect(analyticsRedirectTarget("")).toBe("/reports?workspace=insights&view=cash-flow");
    expect(analyticsRedirectTarget("?view=overview")).toBe(
      "/reports?workspace=insights&view=cash-flow"
    );
    expect(analyticsRedirectTarget("?view=advanced")).toBe(
      "/reports?workspace=insights&view=cash-flow"
    );
    expect(analyticsRedirectTarget("?view=advanced&tab=budget")).toBe(
      "/reports?workspace=insights&view=budget"
    );
    expect(analyticsRedirectTarget("?view=reports&tab=aging")).toBe(
      "/reports?workspace=insights&view=ageing"
    );
    expect(analyticsRedirectTarget("?view=reports&tab=comparison")).toBe(
      "/reports?workspace=insights&view=comparison"
    );
  });

  it("reads the Reports mode and the Insights view from the query string", () => {
    expect(reportsModeFromSearch("")).toBe("reports");
    expect(reportsModeFromSearch("?workspace=home")).toBe("reports");
    expect(reportsModeFromSearch("?workspace=insights&view=budget")).toBe("insights");
    expect(insightsViewFromSearch("?view=ageing")).toBe("ageing");
    expect(insightsViewFromSearch("?view=usage")).toBe("cash-flow");
  });
});

describe("period windows", () => {
  const today = new Date("2026-11-17T08:00:00Z"); // 17 Nov 2026, 12:00 in the UAE
  it("matches the server's calendar windows", () => {
    expect(periodWindow("month", today)).toEqual({ from: "2026-11-01", to: "2026-11-30" });
    expect(periodWindow("quarter", today)).toEqual({ from: "2026-10-01", to: "2026-12-31" });
    expect(periodWindow("year", today)).toEqual({ from: "2026-01-01", to: "2026-12-31" });
    expect(periodWindow("quarter", new Date("2026-02-03T08:00:00Z"))).toEqual({
      from: "2026-01-01",
      to: "2026-03-31",
    });
    expect(trailingYearStart(today)).toBe("2025-12-01");
  });

  it("uses the UAE date, not the browser date (22:30 UTC on 30 Nov is 1 Dec in the UAE)", () => {
    const instant = new Date("2026-11-30T22:30:00Z");
    expect(todayIso(instant)).toBe("2026-12-01");
    expect(periodWindow("month", instant)).toEqual({ from: "2026-12-01", to: "2026-12-31" });
    expect(periodWindow("quarter", instant)).toEqual({ from: "2026-10-01", to: "2026-12-31" });
    expect(periodWindow("year", new Date("2026-12-31T21:00:00Z"))).toEqual({
      from: "2027-01-01",
      to: "2027-12-31",
    });
    expect(trailingYearStart(instant)).toBe("2026-01-01");
    expect(trailingYearStart(new Date("2026-01-15T08:00:00Z"))).toBe("2025-02-01");
  });

  it("builds comparison ranges from the UAE date", () => {
    const { current, previous } = buildComparisonRanges({}, new Date("2026-11-30T22:30:00Z"));
    const key = (d: Date) => `${d.getMonth() + 1}/${d.getDate()}`;
    expect([key(current.from), key(current.to), key(previous.to)]).toEqual([
      "12/1",
      "12/1",
      "11/30",
    ]);
  });
});

describe("comparison deltas", () => {
  const m = (metric: string, current: number, previous: number, changePercent: number) => ({
    metric,
    current,
    previous,
    change: current - previous,
    changePercent,
  });
  it("tones by meaning: revenue up is good, expenses up is bad", () => {
    expect(comparisonDelta(m("Total Revenue", 120, 100, 20), "vs Q3")).toMatchObject({
      label: "+20.0%",
      direction: "up",
      tone: "positive",
    });
    expect(comparisonDelta(m("Total Expenses", 120, 100, 20), "vs Q3")).toMatchObject({
      direction: "up",
      tone: "negative",
    });
    expect(comparisonDelta(m("Total Expenses", 80, 100, -20), "vs Q3")?.tone).toBe("positive");
  });

  it("shows no delta when there is nothing to compare with", () => {
    expect(comparisonDelta(m("Net Profit", 50, 0, 0), "vs Q3")).toBeUndefined();
  });

  it("every server metric name has an English and Arabic label (no raw metric names)", () => {
    const enCat = en as Record<string, string>;
    const arCat = ar as Record<string, string>;
    for (const key of Object.values(COMPARISON_METRIC_KEYS)) {
      expect(enCat[key]).toBeTruthy();
      expect(arCat[key]).toMatch(/[؀-ۿ]/);
    }
  });
});

describe("catalogue labels in sentence case (spec 2.1)", () => {
  it("lower-cases words after the first, keeps acronyms, leaves Arabic alone", async () => {
    const { sentenceCase } = await import("../../client/src/pages/reports/model/sentenceCase");
    expect(sentenceCase("Profit & Loss", "en")).toBe("Profit & loss");
    expect(sentenceCase("Financial Statements Center", "en")).toBe("Financial statements center");
    expect(sentenceCase("A/R Aging", "en")).toBe("A/R aging");
    expect(sentenceCase("VAT Summary", "en")).toBe("VAT summary");
    expect(sentenceCase("WPS / SIF Summary", "en")).toBe("WPS / SIF summary");
    expect(sentenceCase("قائمة الدخل", "ar")).toBe("قائمة الدخل");
  });
});
