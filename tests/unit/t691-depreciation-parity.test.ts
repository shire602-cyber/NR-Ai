/**
 * T-691: the Reports depreciation schedule uses the same integer-fils rule as the depreciation
 * run (server/services/fixed-assets/calc.ts), including the month after a prorated first month
 * and the exact-remainder final month. The shared copy is compared with the server function over
 * a generated corpus, then the report row is checked against the server amount.
 */
import { describe, expect, it } from "vitest";
import { depreciationFor as serverDepreciationFor } from "../../server/services/fixed-assets/calc";
import { depreciationFor as sharedDepreciationFor } from "../../shared/fixed-asset-depreciation";
import {
  calculateDepreciationScheduleRow,
  startOfReportMonth,
} from "../../client/src/pages/reports/model/reportDocuments";
import type { FixedAssetValuationRow } from "../../client/src/pages/reports/model/reportTypes";

function asset(over: Partial<FixedAssetValuationRow> = {}): FixedAssetValuationRow {
  return {
    id: "a1",
    asset_name: "CNC Router",
    asset_number: "FA-1",
    category: "Equipment",
    purchase_date: "2026-01-15",
    purchase_cost: "12000",
    salvage_value: "0",
    useful_life_years: 1,
    depreciation_method: "straight_line",
    accumulated_depreciation: "0",
    net_book_value: "12000",
    location: null,
    serial_number: null,
    status: "active",
    disposal_date: null,
    disposal_amount: null,
    purchaseCost: 12000,
    salvageValue: 0,
    accumulatedDepreciation: 0,
    netBookValue: 12000,
    ...over,
  };
}

describe("T-691 depreciation schedule parity with the server calc", () => {
  it("shared copy matches the server calc over a generated corpus", () => {
    let seed = 20261207;
    const rnd = (n: number) => {
      seed = (seed * 1664525 + 1013904223) % 4294967296;
      return seed % n;
    };
    for (let i = 0; i < 400; i++) {
      const costFils = (rnd(5_000_000) + 1000) * 1;
      const input = {
        costFils,
        salvageFils: rnd(3) === 0 ? rnd(Math.floor(costFils / 4)) : 0,
        revaluationFils: rnd(5) === 0 ? rnd(50000) : 0,
        impairmentFils: rnd(5) === 0 ? rnd(50000) : 0,
        usefulLifeYears: rnd(7) + 1,
        method: rnd(3) === 0 ? "declining_balance" : "straight_line",
        purchaseDate: `${2024 + rnd(2)}-${String(rnd(12) + 1).padStart(2, "0")}-${String(
          rnd(28) + 1
        ).padStart(2, "0")}`,
        accumulatedFils: rnd(3) === 0 ? rnd(Math.floor(costFils / 3)) : 0,
        isDepreciable: rnd(10) !== 0,
        rebased: rnd(4) === 0,
      };
      const year = 2024 + rnd(8);
      const month = rnd(12) + 1;
      expect(sharedDepreciationFor(input, year, month)).toEqual(
        serverDepreciationFor(input, year, month)
      );
    }
  });

  it("report row after a prorated first month equals the server amount, not an average", () => {
    // 12,000 over 12 months bought on the 15th: prorated Jan, then fixed 1,000 each month and
    // the remainder in the last month. Accumulated after January = 1,000 * 17/31 = 548.39.
    const accumulated = 548.39;
    const row = calculateDepreciationScheduleRow(
      asset({
        accumulatedDepreciation: accumulated,
        accumulated_depreciation: String(accumulated),
        netBookValue: 12000 - accumulated,
        net_book_value: String(12000 - accumulated),
      }),
      startOfReportMonth(new Date(2026, 1, 10))
    );
    const server = serverDepreciationFor(
      {
        costFils: 1_200_000,
        salvageFils: 0,
        usefulLifeYears: 1,
        method: "straight_line",
        purchaseDate: "2026-01-15",
        accumulatedFils: 54_839,
        isDepreciable: true,
      },
      2026,
      2
    );
    expect(server.amountFils).toBe(100_000);
    // The old client rule spread what was left over the months remaining (about 1,041.97).
    expect(Math.round(row.monthlyDepreciation * 100)).toBe(server.amountFils);
    expect(row.monthlyDepreciation).toBe(1000);
  });

  it("prorates the acquisition month and takes the remainder in the final month", () => {
    const first = calculateDepreciationScheduleRow(
      asset(),
      startOfReportMonth(new Date(2026, 0, 20))
    );
    const serverFirst = serverDepreciationFor(
      {
        costFils: 1_200_000,
        salvageFils: 0,
        usefulLifeYears: 1,
        method: "straight_line",
        purchaseDate: "2026-01-15",
        accumulatedFils: 0,
        isDepreciable: true,
      },
      2026,
      1
    );
    expect(Math.round(first.monthlyDepreciation * 100)).toBe(serverFirst.amountFils);
    expect(first.prorationFactor).toBeCloseTo(17 / 31, 6);

    // Final month (Jan 2027, elapsed 12 = lastMonth for a mid-month purchase): exact remainder.
    const accBefore = 11_000.01;
    const last = calculateDepreciationScheduleRow(
      asset({
        accumulatedDepreciation: accBefore,
        accumulated_depreciation: String(accBefore),
        netBookValue: 12000 - accBefore,
        net_book_value: String(12000 - accBefore),
      }),
      startOfReportMonth(new Date(2027, 0, 10))
    );
    expect(last.monthlyDepreciation).toBeCloseTo(999.99, 2);
  });
});
