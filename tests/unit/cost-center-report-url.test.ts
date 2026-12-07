import { describe, expect, it } from "vitest";
import { costCenterReportRequest } from "../../client/src/lib/cost-center-report-url";

const period = { startDate: "2026-01-01", endDate: "2026-03-31" };

describe("costCenterReportRequest (T-679)", () => {
  it("includes both dates in the URL and query key for a valid period", () => {
    const r = costCenterReportRequest("co1", "cc1", period, true);
    expect(r.url).toBe(
      "/api/companies/co1/cost-centers/cc1/report?startDate=2026-01-01&endDate=2026-03-31"
    );
    expect(r.queryKey).toEqual([r.url]);
  });

  it("changes the query key when the period changes", () => {
    const a = costCenterReportRequest("co1", "cc1", period, true);
    const b = costCenterReportRequest("co1", "cc1", { ...period, endDate: "2026-06-30" }, true);
    expect(a.queryKey).not.toEqual(b.queryKey);
  });

  it("leaves the dates out for an invalid period", () => {
    const r = costCenterReportRequest(
      "co1",
      "cc1",
      { startDate: "2026-05-01", endDate: "2026-01-01" },
      false
    );
    expect(r.url).toBe("/api/companies/co1/cost-centers/cc1/report");
    expect(r.queryKey).toEqual(["/api/companies/co1/cost-centers/cc1/report"]);
    expect(r.url).not.toContain("startDate");
    expect(r.url).not.toContain("endDate");
  });
});
