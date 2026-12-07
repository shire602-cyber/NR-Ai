// @vitest-environment jsdom
/**
 * T-068: the VAT queue row mapper, with the VAT engine injected (no database).
 */
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { loadNamespaces, useI18n } from "@/lib/i18n";
import { VatQueueStatusCell } from "@/pages/firm/BulkOperations";
import { summariseVatQueue } from "../../shared/vat-queue-totals";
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
  nrTableEligible: true,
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

describe("group member row and totals", () => {
  const zeros = {
    box8TotalAmount: 0,
    box3ReverseChargeAmount: 0,
    box6ImportsAmount: 0,
    box7ImportsAdjAmount: 0,
    box2TouristRefundAmount: 0,
    box11TotalAmount: 0,
    box14PayableTax: 0,
  };

  it("carries the representative's status on a filed-by-group row", async () => {
    const filedByGroup = { companyId: "rep", companyName: "Group Rep LLC", status: "submitted" };
    const row = await buildVatQueueRow(company, {
      requested: null,
      now: NOW,
      compute: fakeEngine(zeros),
      vatGroupMember: true,
      filedByGroup,
    });
    expect(row.status).toBe("none");
    expect(row.filedByGroup).toEqual(filedByGroup);
    const plain = await buildVatQueueRow(company, {
      requested: null,
      now: NOW,
      compute: fakeEngine(zeros),
    });
    expect(plain.filedByGroup).toBeNull();
  });

  it("counts a failed group member under leftOut, not under groupExcluded", () => {
    expect(
      summariseVatQueue([
        { vatPayable: null, vatGroupMember: true },
        { vatPayable: 50, vatGroupMember: true },
        { vatPayable: null },
        { vatPayable: 20 },
        { vatPayable: -5 },
      ])
    ).toEqual({ totalVatPayable: 20, totalVatRefund: 5, leftOut: 2, groupExcluded: 1 });
  });

  it("keeps a filed-by-group row out of the totals even when it is no longer a group member", () => {
    const filedByGroup = { companyId: "rep", companyName: "Group Rep LLC", status: "filed" };
    expect(
      summariseVatQueue([
        { vatPayable: 70, vatGroupMember: false, filedByGroup },
        { vatPayable: -9, filedByGroup },
        { vatPayable: null, filedByGroup },
        { vatPayable: 20, filedByGroup: null },
      ])
    ).toEqual({ totalVatPayable: 20, totalVatRefund: 0, leftOut: 1, groupExcluded: 2 });
  });
});

describe("group return counted once (T-085)", () => {
  it("sums the representative's group row and keeps members and partial rows out", () => {
    expect(
      summariseVatQueue([
        { vatPayable: 350, vatGroupMember: true, groupRepresentative: true },
        { vatPayable: 100, vatGroupMember: true },
        { vatPayable: 200, vatGroupMember: true },
        { vatPayable: 50, partialGroupCoverage: true },
        { vatPayable: -8, vatGroupMember: true, groupRepresentative: true },
        { vatPayable: 20 },
      ])
    ).toEqual({ totalVatPayable: 370, totalVatRefund: 8, leftOut: 0, groupExcluded: 3 });
  });
});

describe("group row never carries filed-by-group or partial flags (T-085)", () => {
  it("is not the group row when the period is filed by another group", async () => {
    const filedByGroup = { companyId: "rep2", companyName: "Other Rep", status: "filed" };
    const row = await buildVatQueueRow(company, {
      requested: null,
      now: NOW,
      compute: fakeEngine({
        box8TotalAmount: 0,
        box3ReverseChargeAmount: 0,
        box6ImportsAmount: 0,
        box7ImportsAdjAmount: 0,
        box2TouristRefundAmount: 0,
        box11TotalAmount: 0,
        box14PayableTax: 0,
      }),
      vatGroupMember: true,
      groupRepresentative: false,
      filedByGroup,
    });
    expect(row.groupRepresentative).toBe(false);
    expect(summariseVatQueue([{ ...row, vatPayable: 70 }]).totalVatPayable).toBe(0);
  });
});

describe("contradictory double filing (T-098)", () => {
  it("flags the row with VAT_DOUBLE_FILING and keeps it out of the totals, group row included", async () => {
    const row = await buildVatQueueRow(company, {
      requested: null,
      now: NOW,
      compute: fakeEngine({
        box8TotalAmount: 0,
        box3ReverseChargeAmount: 0,
        box6ImportsAmount: 0,
        box7ImportsAdjAmount: 0,
        box2TouristRefundAmount: 0,
        box11TotalAmount: 0,
        box14PayableTax: 0,
      }),
      doubleFiling: true,
    });
    expect(row.doubleFiling).toBe(true);
    expect(row.issues).toContain("VAT_DOUBLE_FILING");
    expect(
      summariseVatQueue([
        { vatPayable: 70, doubleFiling: true },
        { vatPayable: 350, vatGroupMember: true, groupRepresentative: true, doubleFiling: true },
        { vatPayable: 20 },
      ])
    ).toEqual({ totalVatPayable: 20, totalVatRefund: 0, leftOut: 0, groupExcluded: 2 });
  });
});

describe("VatQueueStatusCell", () => {
  async function render(
    locale: "en" | "ar",
    entry: Parameters<typeof VatQueueStatusCell>[0]["entry"]
  ) {
    await loadNamespaces(locale, ["pages", "firmOps"]);
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const container = document.createElement("div");
    const root = createRoot(container);
    act(() => {
      useI18n.getState().setLocale(locale);
      root.render(createElement(VatQueueStatusCell, { entry }));
    });
    const text = container.textContent ?? "";
    act(() => root.unmount());
    useI18n.setState({ locale: "en" });
    return text;
  }
  const entry = {
    status: "none",
    filedByGroup: { companyId: "rep", companyName: "Group Rep LLC", status: "submitted" },
  };

  it("shows filed by group with the representative's name and status in English", async () => {
    const text = await render("en", entry);
    expect(text).toContain("Filed by group");
    expect(text).toContain("Group return on Group Rep LLC");
    expect(text).toContain("Submitted");
    expect(text).not.toContain("Not started");
  });

  it("shows the same state in Arabic", async () => {
    const text = await render("ar", entry);
    expect(text).toContain("مقدَّم عبر المجموعة");
    expect(text).toContain("إقرار المجموعة لدى Group Rep LLC");
    expect(text).toContain("مُقدَّم");
    expect(text).not.toContain("Filed by group");
    expect(text).not.toContain("Submitted");
    expect(text).not.toContain("لم يبدأ");
  });

  it("shows only the state label when the representative is not visible", async () => {
    const nameless = {
      status: "none",
      filedByGroup: { companyId: null, companyName: null, status: null },
    };
    expect(await render("en", nameless)).toBe("Filed by group");
    expect(await render("ar", nameless)).toBe("مقدَّم عبر المجموعة");
  });

  it("labels a ready return in English and Arabic instead of falling back to Draft", async () => {
    const ready = {
      status: "none",
      filedByGroup: { companyId: "rep", companyName: "Group Rep LLC", status: "ready" },
    };
    const en = await render("en", ready);
    expect(en).toContain("Ready to file");
    expect(en).not.toContain("Draft");
    const ar = await render("ar", ready);
    expect(ar).toContain("جاهز للتقديم");
    expect(ar).not.toContain("مسودة");
    expect(await render("en", { status: "ready", filedByGroup: null })).toBe("Ready to file");
  });

  it("falls back to the member's own status without a group", async () => {
    expect(await render("en", { status: "none", filedByGroup: null })).toBe("Not started");
  });
});
