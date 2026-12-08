/**
 * T-601: ctLedgerPreview feeds the same prior-period facts (loss brought forward, interest carried
 * forward, prior SBR cap) and the CT profile (QFZP) as the saved return, through the one shared
 * computeCtWithPriorFacts. Each case compares the preview with computeReturnState.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const state = vi.hoisted(() => ({
  prior: {
    lossBroughtForward: 0,
    interestCarriedForward: 0,
    priorPeriodsExceededRevenueCap: false,
  },
  profile: { isQfzp: false, mneGroupRevenue: null as number | null, adviserReviewPending: false },
  books: {
    rows: [] as unknown[],
    tags: {
      interestExpense: 0,
      interestIncome: 0,
      relatedPartyActivity: 0,
      qfzpQualifyingIncome: 0,
      qfzpNonQualifyingIncome: 0,
      hasQfzpTags: false,
      corporateTaxExpenseExcluded: 0,
    },
  },
  revenue: 1_000_000,
  expenses: 0,
}));

vi.mock("../../server/reporting", () => ({
  profitAndLoss: async () => ({ totalIncome: state.revenue, totalExpenses: state.expenses }),
}));
vi.mock("../../server/services/corporate-tax/repository", () => ({
  getPriorCtFacts: async () => state.prior,
  getCtProfile: async () => state.profile,
  readCtBooks: async () => state.books,
  assertCtFunctionalCurrencyAed: async () => undefined,
  relatedPartyRegisterTotal: async () => 0,
}));

import { computeReturnState } from "../../server/services/corporate-tax/engine";
import { ctLedgerPreview } from "../../server/services/corporate-tax/ledger-preview";

const FROM = "2025-01-01";
const TO = "2025-12-31";

async function returnTax(): Promise<number> {
  const { computation } = await computeReturnState(
    {
      id: "r1",
      companyId: "c1",
      taxPeriodStart: new Date("2024-12-31T20:00:00Z"),
      taxPeriodEnd: new Date("2025-12-31T19:59:59Z"),
      totalRevenue: String(state.revenue),
      totalExpenses: String(state.expenses),
      totalDeductions: "0",
      smallBusinessRelief: false,
      workpaper: {},
    } as never,
    {
      books: state.books as never,
      totals: { totalRevenue: state.revenue, totalExpenses: state.expenses },
      periodStart: FROM,
      periodEnd: TO,
    }
  );
  return computation.taxPayable;
}

beforeEach(() => {
  state.prior = {
    lossBroughtForward: 0,
    interestCarriedForward: 0,
    priorPeriodsExceededRevenueCap: false,
  };
  state.profile = { isQfzp: false, mneGroupRevenue: null, adviserReviewPending: false };
  state.books.tags = {
    interestExpense: 0,
    interestIncome: 0,
    relatedPartyActivity: 0,
    qfzpQualifyingIncome: 0,
    qfzpNonQualifyingIncome: 0,
    hasQfzpTags: false,
    corporateTaxExpenseExcluded: 0,
  };
  state.revenue = 1_000_000;
  state.expenses = 0;
});

describe("T-601 ctLedgerPreview matches the saved return", () => {
  it("plain company is unchanged: 9% over the 375,000 band", async () => {
    const p = await ctLedgerPreview("c1", FROM, TO);
    expect(p.liability.taxPayable).toBe(56_250);
    expect(p.liability.taxPayable).toBe(await returnTax());
  });

  it("losses brought forward: 1,000,000 profit and 400,000 losses gives 20,250", async () => {
    state.prior.lossBroughtForward = 400_000;
    const p = await ctLedgerPreview("c1", FROM, TO);
    expect(p.liability.taxPayable).toBe(20_250);
    expect(p.liability.taxPayable).toBe(await returnTax());
  });

  it("interest carried forward matches the return", async () => {
    state.revenue = 2_000_000;
    state.expenses = 1_900_000;
    state.prior.interestCarriedForward = 500_000;
    state.books.tags.interestExpense = 100_000;
    const p = await ctLedgerPreview("c1", FROM, TO);
    expect(p.liability.interestLimitation).not.toBeNull();
    expect(p.liability.taxPayable).toBe(await returnTax());
  });

  it("a prior period above the SBR revenue cap makes the preview not SBR-eligible", async () => {
    state.revenue = 2_000_000;
    state.prior.priorPeriodsExceededRevenueCap = true;
    const p = await ctLedgerPreview("c1", FROM, TO);
    expect(p.sbrEligible).toBe(false);
    expect(p.liability.smallBusinessRelief.ineligibleReason).toBe("prior_period_cap");
    expect(p.liability.taxPayable).toBe(await returnTax());
    state.prior.priorPeriodsExceededRevenueCap = false;
    expect((await ctLedgerPreview("c1", FROM, TO)).sbrEligible).toBe(true);
  });

  it("a QFZP profile is applied and matches the return", async () => {
    state.profile.isQfzp = true;
    state.books.tags.hasQfzpTags = true;
    state.books.tags.qfzpQualifyingIncome = 1_000_000;
    const p = await ctLedgerPreview("c1", FROM, TO);
    expect(p.liability.qfzp).not.toBeNull();
    expect(p.sbrEligible).toBe(false);
    expect(p.liability.taxPayable).toBe(await returnTax());
  });
});
