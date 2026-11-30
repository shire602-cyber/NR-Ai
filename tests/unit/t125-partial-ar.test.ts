import { describe, expect, it } from "vitest";
import {
  calculateHealthScore,
  generateAlertsForClient,
  rankClients,
} from "../../server/services/firm-command-center.service";
import { sumReceivables } from "../../server/services/firm/receivables.service";

describe("T-125: unknown A/R is null and never reads as clean", () => {
  it("sumReceivables counts the companies it skips", () => {
    const total = sumReceivables(
      new Map([
        ["a", { companyId: "a", open: 10, overdue: 5, openCount: 1, overdueCount: 1 }],
        ["b", { companyId: "b", open: null, overdue: null, openCount: 2, overdueCount: 1 }],
      ])
    );
    expect(total).toEqual({ open: 10, overdue: 5, unknownCount: 1 });
  });

  const base = {
    companyId: "c",
    companyName: "Acme",
    missingDocuments: 0,
    overdueInvoiceCount: 2,
    vatStatus: "filed",
    vatReference: "REF",
    vatDueDate: null,
    receiptBacklog: 0,
    lastActivityAt: new Date(),
    onboardingCompleted: true,
  };

  it("an unknown overdue balance with overdue invoices costs points; none costs nothing", () => {
    const clean = calculateHealthScore({ ...base, overdueBalance: 0, overdueInvoiceCount: 0 });
    const unknown = calculateHealthScore({ ...base, overdueBalance: null });
    const unknownNone = calculateHealthScore({
      ...base,
      overdueBalance: null,
      overdueInvoiceCount: 0,
    });
    expect(unknown.score).toBeLessThan(clean.score);
    expect(unknownNone.score).toBe(clean.score);
  });

  it("the overdue alert uses count-only wording when the amount is unknown", () => {
    const alerts = generateAlertsForClient({
      ...base,
      overdueBalance: null,
      vatStatus: null,
      vatDueDate: null,
    } as never);
    const a = alerts.find((x) => x.alertType === "overdue_balance");
    expect(a?.message).toContain("2 overdue invoices");
    expect(a?.message).not.toContain("AED 0");
  });

  it("unknown overdue balances rank last in both directions", () => {
    const rows = [
      { companyId: "x", companyName: "x", healthScore: 1, revenue: 0, complianceScore: 1 },
      { companyId: "y", companyName: "y", healthScore: 1, revenue: 0, complianceScore: 1 },
      { companyId: "z", companyName: "z", healthScore: 1, revenue: 0, complianceScore: 1 },
    ];
    const withBalance = [
      { ...rows[0], overdueBalance: null },
      { ...rows[1], overdueBalance: 5 },
      { ...rows[2], overdueBalance: 9 },
    ];
    expect(rankClients(withBalance, "overdue", "desc").map((r) => r.companyId)).toEqual([
      "z",
      "y",
      "x",
    ]);
    expect(rankClients(withBalance, "overdue", "asc").map((r) => r.companyId)).toEqual([
      "y",
      "z",
      "x",
    ]);
  });
});
