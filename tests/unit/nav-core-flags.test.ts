import { describe, expect, it } from "vitest";
import { CUSTOMER_GROUPS, splitNavItems } from "../../client/src/components/layout/nav-config";
import { isCoreReport, reportCatalog, splitCoreReports } from "../../client/src/lib/reportCatalog";

const specialistUrls = (groupKey: string) =>
  splitNavItems(CUSTOMER_GROUPS.find((g) => g.key === groupKey)!.items).specialist.map(
    (i) => i.url
  );

describe("T-797 core vs specialist navigation flags", () => {
  it("marks the audited specialist nav items per group", () => {
    expect(specialistUrls("purchases")).toEqual(["/purchase-orders", "/expense-claims"]);
    expect(specialistUrls("accounting")).toEqual([
      "/fixed-assets",
      "/budgets",
      "/cost-centers",
      "/exchange-rates",
      "/month-end",
    ]);
    expect(specialistUrls("compliance")).toEqual([
      "/vat-bad-debt-relief",
      "/tax-return-archive",
      "/evidence-center",
    ]);
    for (const key of ["sales", "banking"]) expect(specialistUrls(key)).toEqual([]);
  });

  it("splitNavItems partitions without losing or reordering items", () => {
    for (const group of CUSTOMER_GROUPS) {
      const { core, specialist } = splitNavItems(group.items);
      expect(core.length + specialist.length).toBe(group.items.length);
      expect(core.every((i) => !i.specialist)).toBe(true);
    }
    const tax = splitNavItems(CUSTOMER_GROUPS.find((g) => g.key === "compliance")!.items);
    expect(tax.core.map((i) => i.url)).toContain("/settings/einvoicing");
  });

  it("flags about nine everyday reports in the single report catalogue", () => {
    const coreIds = reportCatalog.filter(isCoreReport).map((r) => r.id);
    expect(coreIds.sort()).toEqual(
      [
        "ap-aging",
        "ar-aging",
        "balance-sheet",
        "cash-flow",
        "customer-balances",
        "profit-loss",
        "trial-balance",
        "vat-return",
        "vat-summary",
        "vendor-balances",
      ].sort()
    );
    const { core, more } = splitCoreReports(reportCatalog);
    expect(core.length + more.length).toBe(reportCatalog.length);
    expect(more.length).toBeGreaterThan(core.length);
  });
});
