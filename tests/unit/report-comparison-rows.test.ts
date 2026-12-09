/**
 * R20-09: the Reports period-comparison rows are a pure builder (reports/comparisons) instead of a
 * 2,900-line memo inside useReportsPage. These tests pin its behaviour: one row per metric in the
 * original order, every preset metric present, and values read from the memo's tracked inputs.
 */
import { describe, expect, it } from "vitest";
import * as fx from "./helpers/comparison-rows-fixture";
import { reportComparisonPresets } from "../../client/src/lib/reportCatalog";
import { buildComparisonRows } from "../../client/src/pages/reports/comparisons/buildComparisonRows";

const input = fx.buildComparisonRowsFixture;

const row = (rows: ReturnType<typeof buildComparisonRows>, id: string) => {
  const found = rows.find((r) => r.id === id);
  if (!found) throw new Error(`missing comparison row ${id}`);
  return found;
};

describe("buildComparisonRows (R20-09)", () => {
  it("emits one uniquely identified row per metric, covering every comparison preset", () => {
    const rows = buildComparisonRows(input());
    expect(rows).toHaveLength(152);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    expect(rows[0].id).toBe("revenue");
    expect(rows[rows.length - 1].id).toBe("ledger-activity");
    const ids = new Set(rows.map((r) => r.id));
    for (const preset of reportComparisonPresets) {
      for (const metricId of preset.metricIds) expect(ids.has(metricId)).toBe(true);
    }
  });

  it("reads statement, document and snapshot inputs into the matching rows", () => {
    const rows = buildComparisonRows(input());
    expect(row(rows, "revenue")).toMatchObject({ current: 5000, previous: 3000, delta: 2000 });
    expect(row(rows, "net-profit")).toMatchObject({ current: 900, previous: -100 });
    expect(row(rows, "vat-due")).toMatchObject({ current: 250, previous: 180 });
    // Active (non-void) invoices by document date: a + b in the current range, c in the previous.
    expect(row(rows, "invoice-value")).toMatchObject({ current: 1500, previous: 700 });
    expect(row(rows, "invoice-count")).toMatchObject({ current: 2, previous: 1 });
    expect(row(rows, "fx-unrealized-exposure").current).toBe(55);
    expect(row(rows, "consolidation-review-items").current).toBe(2);
  });

  it("treats missing statements (undefined member paths) as zero, like the original memo", () => {
    const rows = buildComparisonRows(
      input({
        comparisonCurrentProfitLoss: {
          netProfit: undefined,
          totalExpenses: undefined,
          totalRevenue: undefined,
        },
        comparisonCurrentVat: { netVATPayable: undefined },
      })
    );
    expect(row(rows, "revenue").current).toBe(0);
    expect(row(rows, "vat-due").current).toBe(0);
    expect(rows.every((r) => Number.isFinite(r.current) && Number.isFinite(r.previous))).toBe(true);
  });

  it("T-406: a non-AED base omits the corporate tax row and keeps total exposure to VAT only", () => {
    const base = buildComparisonRows(input());
    expect(row(base, "corporate-tax-payable").current).toBe(300);
    const notAed = buildComparisonRows(input({ corporateTaxNotAed: true }));
    expect(notAed.some((r) => r.id === "corporate-tax-payable")).toBe(false);
    expect(row(notAed, "total-tax-exposure")).toMatchObject({ current: 250, previous: 180 });
    expect(row(base, "total-tax-exposure").current).toBe(550);
    // T-377: the signal says VAT only when CT is excluded, and VAT plus corporate tax otherwise.
    expect(row(notAed, "total-tax-exposure").signal).toBe("VAT only");
    expect(row(base, "total-tax-exposure").signal).toBe("VAT plus corporate tax");
  });
  it("T-489: money rows carry the report currency; tax rows, percentages and days do not", () => {
    const aed = buildComparisonRows(input());
    const usd = buildComparisonRows(input({ reportCurrency: "USD" }));
    for (const id of ["revenue", "net-profit", "open-receivables", "burn-rate"]) {
      expect(row(aed, id).currency).toBe("AED");
      expect(row(usd, id).currency).toBe("USD");
    }
    for (const id of ["vat-due", "corporate-tax-payable", "total-tax-exposure"]) {
      expect(row(usd, id).currency).toBe("AED");
    }
    // Only the currency label changes: figures, and every non-money row, are identical.
    expect(usd.map((r) => ({ ...r, currency: "" }))).toEqual(
      aed.map((r) => ({ ...r, currency: "" }))
    );
    for (const r of aed.filter(
      (x) => x.currency === "%" || x.currency === "days" || x.currency === "count"
    )) {
      expect(row(usd, r.id).currency).toBe(r.currency);
    }
    expect(aed.some((r) => r.currency === "%")).toBe(true);
    expect(usd.some((r) => r.currency === "USD")).toBe(true);
  });
});
