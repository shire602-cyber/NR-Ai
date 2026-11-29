/**
 * T-068: the VAT queue row mapper, with the VAT engine injected (no database).
 */
import { describe, expect, it, vi } from "vitest";
import {
  buildVatQueueRow,
  resolveBulkPeriod,
  resolveVatQueuePeriod,
} from "../../server/services/firm/bulk.service";

const company = {
  id: "11111111-1111-4111-8111-111111111111",
  name: "Acme Trading",
  trnVatNumber: "100000000000003",
  vatPeriodStartMonth: 1,
  vatFilingFrequency: "Quarterly",
};
const NOW = new Date("2026-11-29T08:00:00Z");

function fakeEngine(boxesFils: Record<string, number>, over: Record<string, unknown> = {}) {
  return vi.fn(async () => ({ boxesFils, complete: true, issues: [], ...over })) as never;
}

describe("buildVatQueueRow", () => {
  it("sums sales in fils and converts once; payable keeps its sign", async () => {
    const compute = fakeEngine({
      box8TotalAmount: 130_033,
      // Tourist refund is stored negative and is part of box 8; it is not a supply made.
      box2TouristRefundAmount: -100,
      box3ReverseChargeAmount: 10_010,
      box6ImportsAmount: 20,
      box7ImportsAdjAmount: 3,
      box9ExpensesAmount: 30_000,
      box11TotalAmount: 40_001, // box 11 includes reverse-charge purchases
      box14PayableTax: -2_005,
    });
    const row = await buildVatQueueRow(company, { requested: null, now: NOW, compute });
    expect(row.totalSales).toBe(1201);
    expect(row.totalPurchases).toBe(400.01);
    expect(row.vatPayable).toBe(-20.05);
    expect(row.complete).toBe(true);
  });

  it("nulls every figure and flags VAT_COMPUTE_FAILED when the engine throws", async () => {
    const onError = vi.fn();
    const compute = vi.fn(async () => {
      throw new Error("boom");
    }) as never;
    const row = await buildVatQueueRow(company, { requested: null, now: NOW, compute, onError });
    expect(row.totalSales).toBeNull();
    expect(row.totalPurchases).toBeNull();
    expect(row.vatPayable).toBeNull();
    expect(row.complete).toBe(false);
    expect(row.issues).toEqual(["VAT_COMPUTE_FAILED"]);
    expect(onError).toHaveBeenCalledOnce();
  });

  it("marks VAT group members and carries the latest return status", async () => {
    const compute = fakeEngine({
      box8TotalAmount: 0,
      box3ReverseChargeAmount: 0,
      box6ImportsAmount: 0,
      box7ImportsAdjAmount: 0,
      box2TouristRefundAmount: 0,
      box11TotalAmount: 0,
      box14PayableTax: 0,
    });
    const row = await buildVatQueueRow(company, {
      requested: null,
      now: NOW,
      compute,
      vatGroupMember: true,
      periodStatus: "submitted",
    });
    const unfiled = await buildVatQueueRow(company, { requested: null, now: NOW, compute });
    expect(unfiled.status).toBe("none"); // no return for exactly this period
    expect(row.vatGroupMember).toBe(true);
    expect(row.status).toBe("submitted");
    expect(row.totalSales).toBe(0);
  });
});

describe("resolveVatQueuePeriod", () => {
  it("uses the company's own most recent filed period when none is requested", () => {
    expect(resolveVatQueuePeriod(company, null, NOW)).toMatchObject({
      from: "2026-07-01",
      to: "2026-09-30",
      label: "Q3 2026",
      source: "company",
    });
    const shifted = { ...company, vatPeriodStartMonth: 2 };
    expect(resolveVatQueuePeriod(shifted, null, NOW)).toMatchObject({
      from: "2026-08-01",
      to: "2026-10-31",
      label: "",
      source: "company",
    });
    const monthly = { ...company, vatFilingFrequency: "Monthly" };
    expect(resolveVatQueuePeriod(monthly, null, NOW)).toMatchObject({
      from: "2026-10-01",
      to: "2026-10-31",
      label: "2026-10",
    });
  });

  it("applies a requested period to every company", () => {
    const requested = resolveBulkPeriod("Q2 2026");
    expect(resolveVatQueuePeriod(company, requested, NOW)).toMatchObject({
      from: "2026-04-01",
      to: "2026-06-30",
      source: "requested",
    });
  });
});
