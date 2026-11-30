import { describe, expect, it } from "vitest";
import {
  calculateHealthScore,
  generateAlertsForClient,
  rankClients,
} from "../../server/services/firm-command-center.service";
import {
  clientNeedsAttention,
  fallbackIntervention,
} from "../../client/src/pages/firm/portfolio/helpers";
import { sumReceivables } from "../../server/services/firm/receivables.service";

describe("T-125: unknown A/R is null and never reads as clean", () => {
  it("sumReceivables counts the companies it skips", () => {
    const total = sumReceivables(
      new Map([
        ["a", { companyId: "a", open: 10, overdue: 5, openCount: 1, overdueCount: 1 }],
        ["b", { companyId: "b", open: null, overdue: null, openCount: 2, overdueCount: 1 }],
      ])
    );
    expect(total).toEqual({ open: 10, overdue: 5, unknownOpenCount: 1, unknownOverdueCount: 1 });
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
  it("sumReceivables counts an unknown open and an unknown overdue figure separately", () => {
    const total = sumReceivables(
      new Map([
        ["a", { companyId: "a", open: 10, overdue: null, openCount: 1, overdueCount: 1 }],
        ["b", { companyId: "b", open: null, overdue: 4, openCount: 1, overdueCount: 1 }],
        ["c", { companyId: "c", open: 3, overdue: 0, openCount: 1, overdueCount: 0 }],
      ])
    );
    expect(total).toEqual({ open: 13, overdue: 4, unknownOpenCount: 1, unknownOverdueCount: 1 });
  });

  it("an unknown balance with overdue invoices scores the same 8 points as the >= 10k alert", () => {
    const clean = calculateHealthScore({ ...base, overdueBalance: 0, overdueInvoiceCount: 0 });
    const unknown = calculateHealthScore({ ...base, overdueBalance: null });
    const tenK = calculateHealthScore({ ...base, overdueBalance: 20_000 });
    expect(clean.score - unknown.score).toBe(8);
    expect(unknown.score).toBe(tenK.score);
  });

  it("clientNeedsAttention: unknown A/R counts only when the client has open invoices", () => {
    const c = (outstandingAr: number | null, openInvoiceCount: number) =>
      ({ outstandingAr, openInvoiceCount, vatStatus: null }) as never;
    expect(clientNeedsAttention(c(null, 2))).toBe(true);
    expect(clientNeedsAttention(c(null, 0))).toBe(false);
    expect(clientNeedsAttention(c(0, 0))).toBe(false);
    expect(clientNeedsAttention(c(5, 1))).toBe(true);
  });

  it("fallbackIntervention keeps exposure unknown (null, not 0) when open A/R is null", () => {
    const client = (openAr: number | null) =>
      ({
        priority: "on_track",
        assignedStaff: ["x"],
        nextBestAction: "Review",
        bookkeeping: { status: "on_track", blockers: [], openAr },
        vat: { status: "filed", blockers: [], dueDate: null, daysTilDue: null },
        corporateTax: { status: "filed", blockers: [], dueDate: null, daysTilDue: null },
        accounting: { blockers: [] },
        services: [],
      }) as never;
    expect(fallbackIntervention(client(null)).exposureAed).toBeNull();
    expect(fallbackIntervention(client(12.4)).exposureAed).toBe(12);
  });
});
