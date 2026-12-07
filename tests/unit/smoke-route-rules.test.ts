import { describe, expect, it } from "vitest";
import { isExpectedFinalPath, planFirmRoutes } from "../e2e/lib/smoke-route-rules.mjs";

describe("authenticated smoke crawl route rules", () => {
  it("accepts the intentional /advanced-reports redirect but not login or other routes", () => {
    expect(isExpectedFinalPath("/advanced-reports", "/reports")).toBe(true);
    expect(isExpectedFinalPath("/advanced-reports", "/analytics")).toBe(true);
    expect(isExpectedFinalPath("/advanced-reports", "/login")).toBe(false);
    expect(isExpectedFinalPath("/advanced-reports", "/dashboard")).toBe(false);
    expect(isExpectedFinalPath("/invoices", "/invoices")).toBe(true);
    expect(isExpectedFinalPath("/invoices", "/dashboard")).toBe(false);
    expect(isExpectedFinalPath("/reports", "/analytics")).toBe(false);
  });

  const routes = ["/dashboard", "/firm/clients", "/firm/health"];
  it("skips firm routes for a non-firm account under profile=all", () => {
    const plan = planFirmRoutes({ routes, profile: "all", firmContextStatus: 403 });
    expect(plan.routes).toEqual(["/dashboard"]);
    expect(plan.skipped).toEqual(["/firm/clients", "/firm/health"]);
    expect(plan.error).toBeNull();
  });
  it("fails fast for an explicit firm profile", () => {
    const plan = planFirmRoutes({ routes, profile: "firm", firmContextStatus: 403 });
    expect(plan.error).toMatch(/not firm staff/);
  });
  it("keeps everything for firm staff", () => {
    const plan = planFirmRoutes({ routes, profile: "all", firmContextStatus: 200 });
    expect(plan.routes).toEqual(routes);
    expect(plan.skipped).toEqual([]);
  });
});
