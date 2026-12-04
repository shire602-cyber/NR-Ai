/**
 * T-367: the dashboard monthly trend's last bar is month-to-date. On the 10th, a posted journal
 * dated the 25th must not show in the "This month" KPI (to = today) nor in the last trend bar.
 */
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freezeTime, postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();
let t: Tenant;
let restore: () => void;

beforeAll(async () => {
  // The API refuses future-dated postings, so book at month end, then wind the clock back to the
  // 10th: the 25th-dated sale is then a posted entry dated after today (a back-dated clock, an
  // import, a scheduled post), which month-to-date reads must not count.
  restore = freezeTime("2026-11-30T08:00:00Z");
  t = await h.createTenant({ name: "Trend MTD" });
  await postJournalEntry(t, {
    date: "2026-11-05",
    lines: [
      { code: "1010", debit: 1000 },
      { code: "4010", credit: 1000 },
    ],
  });
  await postJournalEntry(t, {
    date: "2026-11-25",
    lines: [
      { code: "1010", debit: 5000 },
      { code: "4010", credit: 5000 },
    ],
  });
  restore();
  restore = freezeTime("2026-11-10T08:00:00Z");
});
afterAll(() => restore());

describe("T-367 monthly trend is month-to-date", () => {
  it("last bar equals the This month KPI and excludes entries dated after today", async () => {
    const stats = await t.as.get(`/api/companies/${t.company.id}/dashboard/stats`);
    expect(stats.status, stats.text).toBe(200);
    const trends = await t.as.get(`/api/companies/${t.company.id}/dashboard/monthly-trends`);
    expect(trends.status, trends.text).toBe(200);
    const last = trends.body[trends.body.length - 1];
    expect(last.key).toBe("2026-11");
    expect(last.revenue).toBe(1000);
    expect(last.revenue).toBe(stats.body.thisMonth.revenue);
    expect(last.netProfit).toBe(stats.body.thisMonth.netProfit);
    expect(stats.body.monthlyTrends[stats.body.monthlyTrends.length - 1].revenue).toBe(1000);
    const profit = await t.as.get(`/api/companies/${t.company.id}/analytics/profit-trend`);
    expect(profit.status, profit.text).toBe(200);
    expect(profit.body[profit.body.length - 1].revenue).toBe(1000);
  });
});
