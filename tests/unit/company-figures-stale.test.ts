import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { markCompanyFiguresStale } from "../../client/src/lib/company-figures";

describe("markCompanyFiguresStale", () => {
  let client: QueryClient;

  beforeEach(() => {
    client = new QueryClient();
  });

  afterEach(() => {
    client.clear();
  });

  it("marks co-1 figure queries stale without clearing data and leaves other companies and non-figure lists untouched", () => {
    const dashboardKey = ["/api/companies", "co-1", "dashboard/stats", "month"] as const;
    const reportsKey = ["/api/companies", "co-1", "reports", "profit-loss"] as const;
    const journalKey = ["/api/companies", "co-1", "journal", "paged", 50] as const;
    const journalEntriesKey = ["/api/companies", "co-1", "journal-entries"] as const;
    const apiReportsKey = ["/api/reports", "co-1", "trial-balance"] as const;
    const stringCashFlowKey = [
      "/api/companies/co-1/reports/cash-flow?from=2026-01-01&to=2026-03-31",
    ] as const;
    const stringApiReportsKey = ["/api/reports/co-1/summary?from=2026-01-01"] as const;

    const otherCompanyDashboardKey = [
      "/api/companies",
      "co-2",
      "dashboard/stats",
      "month",
    ] as const;
    const prefixCollisionKey = ["/api/companies/co-10/dashboard/stats"] as const;
    const invoicesKey = ["/api/companies", "co-1", "invoices"] as const;
    const billsAgingKey = ["/api/companies", "co-1", "bills", "aging"] as const;
    const cashFlowForecastKey = ["cashflow-forecast", "co-1", 90] as const;
    const financialStatementsKey = [
      "/api/companies/co-1/financial-statements/profit-loss?startDate=2026-01-01",
    ] as const;
    const companiesListKey = ["/api/companies"] as const;

    const seededFigures = [
      { key: dashboardKey, data: { revenue: 12000 } },
      { key: reportsKey, data: { netIncome: 5000 } },
      { key: journalKey, data: { pages: [{ entries: [] }] } },
      { key: journalEntriesKey, data: [{ id: "je-1" }] },
      { key: apiReportsKey, data: { rows: [] } },
      { key: stringCashFlowKey, data: { closingCash: 9500 } },
      { key: stringApiReportsKey, data: { total: 4200 } },
      { key: billsAgingKey, data: { total: 3100 } },
      { key: cashFlowForecastKey, data: { days: [] } },
      { key: financialStatementsKey, data: { netIncome: 4100 } },
    ] as const;

    const untouchedKeys = [
      { key: otherCompanyDashboardKey, data: { revenue: 88000 } },
      { key: prefixCollisionKey, data: { revenue: 77000 } },
      { key: invoicesKey, data: [{ id: "inv-1" }] },
      { key: companiesListKey, data: [{ id: "co-1" }, { id: "co-2" }] },
    ] as const;

    for (const { key, data } of [...seededFigures, ...untouchedKeys]) {
      client.setQueryData(key, data);
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
    }

    markCompanyFiguresStale(client, "co-1");

    for (const { key, data } of seededFigures) {
      expect(client.getQueryState(key)?.isInvalidated).toBe(true);
      expect(client.getQueryData(key)).toEqual(data);
    }

    for (const { key, data } of untouchedKeys) {
      expect(client.getQueryState(key)?.isInvalidated).toBe(false);
      expect(client.getQueryData(key)).toEqual(data);
    }
  });

  it("does not throw when called for a company that has no cached keys", () => {
    expect(() => markCompanyFiguresStale(client, "co-without-queries")).not.toThrow();
  });
});
