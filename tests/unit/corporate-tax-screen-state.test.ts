import { describe, expect, it } from "vitest";
import { zCtAmount } from "../../shared/validators/corporate-tax";
import {
  buildDraftBody,
  clampDeduction,
  CT_MAX_DEDUCTION,
  deriveScreenFigures,
  isEmptyCalculation,
  loadFailure,
  returnsListState,
} from "../../client/src/pages/corporateTax/screenState";

describe("corporate tax screen state", () => {
  it("shows an empty list only after a successful empty response", () => {
    expect(returnsListState({ status: "success", fetchStatus: "idle", data: [] })).toBe("empty");
    expect(returnsListState({ status: "pending", fetchStatus: "idle", data: undefined })).toBe(
      "idle"
    );
    expect(returnsListState({ status: "error", fetchStatus: "idle", data: undefined })).toBe(
      "error"
    );
    // A failed refresh of a cached empty list is neither a load error nor a confirmed empty list.
    expect(returnsListState({ status: "error", fetchStatus: "idle", data: [] })).toBe("idle");
  });

  it("separates a failed first load from a failed refresh of cached data", () => {
    expect(loadFailure({ status: "error", data: undefined })).toBe("initial");
    expect(loadFailure({ status: "error", data: [] })).toBe("refresh");
    expect(loadFailure({ status: "error", data: [{}] })).toBe("refresh");
    expect(loadFailure({ status: "success", data: [] })).toBeNull();
    expect(loadFailure({ status: "pending", data: undefined })).toBeNull();
  });

  it("builds a draft only from a calculation or typed workpaper rows", () => {
    const base = {
      periodStart: "2026-01-01",
      periodEnd: "2026-12-31",
      calculation: null,
      manual: null,
      deductions: 0,
      rows: [],
      notes: "",
    };
    const totals = { totalRevenue: 100, totalExpenses: 40 };
    expect(buildDraftBody(base)).toBeNull();
    expect(buildDraftBody({ ...base, calculation: totals, periodEnd: "" })).toBeNull();
    // No typed rows: totals are left out so the server pulls the books (add-backs included).
    const journal = buildDraftBody({ ...base, calculation: totals });
    expect(journal).toMatchObject({ workpaper: { source: "journal_calculation", rows: [] } });
    expect(journal).not.toHaveProperty("totalRevenue");
    expect(journal).not.toHaveProperty("totalExpenses");
    expect(
      buildDraftBody({ ...base, manual: totals, rows: [{ amount: 100 }, { amount: 0 }] })
    ).toMatchObject({
      ...totals,
      workpaper: { source: "manual_workpaper", rows: [{ amount: 100 }] },
    });
  });

  it("distinguishes an active initial fetch from a paused one", () => {
    expect(returnsListState({ status: "pending", fetchStatus: "fetching", data: undefined })).toBe(
      "loading"
    );
    expect(returnsListState({ status: "pending", fetchStatus: "paused", data: undefined })).toBe(
      "paused"
    );
    expect(returnsListState({ status: "success", fetchStatus: "paused", data: [] })).toBe("paused");
  });

  it("keeps cached rows visible when a refresh fails or pauses", () => {
    expect(returnsListState({ status: "success", fetchStatus: "idle", data: [{}] })).toBe("ready");
    expect(returnsListState({ status: "error", fetchStatus: "idle", data: [{}] })).toBe("ready");
    expect(returnsListState({ status: "success", fetchStatus: "paused", data: [{}] })).toBe(
      "ready"
    );
  });
  it("a calculation with no entries and no manual rows is an empty period", () => {
    expect(isEmptyCalculation({ journalEntriesProcessed: 0 }, false)).toBe(true);
    expect(isEmptyCalculation({ journalEntriesProcessed: 0 }, true)).toBe(false);
    expect(isEmptyCalculation({ journalEntriesProcessed: 5 }, false)).toBe(false);
    expect(isEmptyCalculation(null, false)).toBe(false);
  });
});

describe("corporate tax screen figures (T-565)", () => {
  // Server preview with an entertainment add-back: taxable income is above revenue - expenses.
  const server = {
    periodStart: "2026-01-01T00:00:00.000Z",
    periodEnd: "2026-12-31T00:00:00.000Z",
    totalRevenue: 1_000_000,
    totalExpenses: 600_000,
    totalDeductions: 0,
    totalAddBacks: 10_000,
    taxableIncome: 410_000,
    exemptionThreshold: 375_000,
    taxableAmount: 35_000,
    taxRate: 0.09,
    taxPayable: 3_150,
    journalEntriesProcessed: 12,
    smallBusinessRelief: { eligible: false, elected: false, applied: false },
  };
  const base = {
    periodStart: "2026-01-01",
    periodEnd: "2026-12-31",
    defaults: { exemptionThreshold: 375_000, taxRate: 0.09 },
  };

  it("shows the server's taxable income, tax and add-backs when there are no manual rows", () => {
    const f = deriveScreenFigures({ ...base, calculation: server, manual: null, deductions: 0 });
    expect(f).toMatchObject({
      taxableIncome: 410_000,
      taxableAmount: 35_000,
      taxPayable: 3_150,
      totalAddBacks: 10_000,
    });
    // The old client recompute would have given 400,000 and 2,250.
    expect(f!.taxableIncome).not.toBe(server.totalRevenue - server.totalExpenses);
  });

  it("passes the server figures through untouched on the ledger path, deduction typed or not", () => {
    const withDeduction = { ...server, totalDeductions: 5_000, taxableIncome: 405_000 };
    const f = deriveScreenFigures({
      ...base,
      calculation: withDeduction,
      manual: null,
      deductions: 5_000,
    });
    expect(f).toMatchObject({
      taxableIncome: 405_000,
      taxableAmount: 35_000,
      taxPayable: 3_150,
      totalDeductions: 5_000,
    });
    // A book loss stays as the server computed it: the client does not re-apply the deduction.
    const loss = { ...server, taxableIncome: 0, taxableAmount: 0, taxPayable: 0 };
    expect(
      deriveScreenFigures({ ...base, calculation: loss, manual: null, deductions: 5_000 })
    ).toMatchObject({ taxableIncome: 0, taxPayable: 0 });
  });

  it("recomputes only for the manual workpaper path", () => {
    const f = deriveScreenFigures({
      ...base,
      calculation: server,
      manual: { totalRevenue: 800_000, totalExpenses: 300_000 },
      deductions: 0,
    });
    expect(f).toMatchObject({ taxableIncome: 500_000, taxPayable: 11_250 });
    expect(deriveScreenFigures({ ...base, calculation: null, manual: null, deductions: 0 })).toBe(
      null
    );
  });

  it("carries the server's Small Business Relief state through", () => {
    const sbr = { eligible: true, elected: true, applied: true };
    const f = deriveScreenFigures({
      ...base,
      calculation: { ...server, smallBusinessRelief: sbr, taxPayable: 0, taxableAmount: 0 },
      manual: null,
      deductions: 0,
    });
    expect(f).toMatchObject({ taxPayable: 0, smallBusinessRelief: sbr });
  });
});

describe("typed deduction clamp and validator (T-565)", () => {
  it("clamps to 0..max and 2 decimals before it is settled", () => {
    expect(clampDeduction(-5)).toBe(0);
    expect(clampDeduction(Number.NaN)).toBe(0);
    expect(clampDeduction(Number.POSITIVE_INFINITY)).toBe(0);
    expect(clampDeduction(1234.567)).toBe(1234.57);
    expect(clampDeduction(5e15)).toBe(CT_MAX_DEDUCTION);
  });

  it("the server money validator accepts what the clamp produces and rejects the rest", () => {
    expect(zCtAmount.parse(String(clampDeduction(1234.567)))).toBe(1234.57);
    expect(zCtAmount.safeParse("").success).toBe(false);
    expect(zCtAmount.safeParse("-5").success).toBe(false);
    expect(zCtAmount.safeParse("1.234").success).toBe(false);
  });
});
