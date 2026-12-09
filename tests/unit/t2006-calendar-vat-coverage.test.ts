import { describe, it, expect } from "vitest";
import {
  lifecycleKey,
  makeCoveringReturnId,
  type ReturnLifecycle,
} from "../../server/services/vat-autopilot.service";
import { isVatPeriodCompleted } from "../../server/services/compliance-obligations.service";

function makeLifecycle(
  overrides: Partial<ReturnLifecycle> & { returnId: string }
): ReturnLifecycle {
  const filed = overrides.filed ?? true;
  return {
    returnId: overrides.returnId,
    returnStatus: overrides.returnStatus ?? (filed ? "filed" : "draft"),
    stage: overrides.stage ?? (filed ? "filed" : "draft"),
    filed,
    paymentDate: overrides.paymentDate ?? null,
    outputVat: overrides.outputVat ?? 500,
    inputVat: overrides.inputVat ?? 200,
    netVatPayable: overrides.netVatPayable ?? 300,
  };
}

describe("T-2006: calendar VAT period coverage via autopilot containment rule", () => {
  it("treats a monthly period inside a filed quarter as covered and completed", () => {
    const quarterReturn = makeLifecycle({ returnId: "ret-q1-2026", filed: true });
    const returns = new Map<string, ReturnLifecycle>([
      [lifecycleKey("2026-01-01", "2026-03-31"), quarterReturn],
    ]);
    const coveringReturnId = makeCoveringReturnId(returns);

    const janStart = "2026-01-01";
    const janEnd = "2026-01-31";
    const coveringId = coveringReturnId(
      janStart,
      janEnd,
      returns.get(lifecycleKey(janStart, janEnd)) ?? null
    );

    expect(coveringId).toBe("ret-q1-2026");
    expect(isVatPeriodCompleted(undefined, coveringId !== null)).toBe(true);
  });

  it("does not treat a monthly period inside a draft quarter as covered or completed", () => {
    const draftQuarter = makeLifecycle({
      returnId: "ret-q1-draft",
      returnStatus: "draft",
      stage: "draft",
      filed: false,
    });
    const returns = new Map<string, ReturnLifecycle>([
      [lifecycleKey("2026-01-01", "2026-03-31"), draftQuarter],
    ]);
    const coveringReturnId = makeCoveringReturnId(returns);

    const janStart = "2026-01-01";
    const janEnd = "2026-01-31";
    const coveringId = coveringReturnId(
      janStart,
      janEnd,
      returns.get(lifecycleKey(janStart, janEnd)) ?? null
    );

    expect(coveringId).toBeNull();
    expect(isVatPeriodCompleted(undefined, coveringId !== null)).toBe(false);
  });

  it("returns null when a period extends past the filed range (partial coverage)", () => {
    const quarterReturn = makeLifecycle({ returnId: "ret-q1-2026", filed: true });
    const returns = new Map<string, ReturnLifecycle>([
      [lifecycleKey("2026-01-01", "2026-03-31"), quarterReturn],
    ]);
    const coveringReturnId = makeCoveringReturnId(returns);

    const coveringId = coveringReturnId(
      "2026-01-01",
      "2026-04-30",
      returns.get(lifecycleKey("2026-01-01", "2026-04-30")) ?? null
    );

    expect(coveringId).toBeNull();
    expect(isVatPeriodCompleted(undefined, coveringId !== null)).toBe(false);
  });

  it("lets an exact lifecycle match win even when a containing quarter is filed", () => {
    const quarterReturn = makeLifecycle({ returnId: "ret-q1-2026", filed: true });
    const janOwnDraft = makeLifecycle({
      returnId: "ret-jan-2026-draft",
      returnStatus: "draft",
      stage: "draft",
      filed: false,
    });
    const returns = new Map<string, ReturnLifecycle>([
      [lifecycleKey("2026-01-01", "2026-03-31"), quarterReturn],
      [lifecycleKey("2026-01-01", "2026-01-31"), janOwnDraft],
    ]);
    const coveringReturnId = makeCoveringReturnId(returns);

    const janStart = "2026-01-01";
    const janEnd = "2026-01-31";
    const ownLifecycle = returns.get(lifecycleKey(janStart, janEnd)) ?? null;
    expect(ownLifecycle).toBe(janOwnDraft);
    expect(coveringReturnId(janStart, janEnd, ownLifecycle)).toBeNull();
  });

  it("treats a period covered by three contiguous filed monthly returns as covered", () => {
    const janReturn = makeLifecycle({ returnId: "ret-jan-2026", filed: true });
    const febReturn = makeLifecycle({ returnId: "ret-feb-2026", filed: true });
    const marReturn = makeLifecycle({ returnId: "ret-mar-2026", filed: true });
    const returns = new Map<string, ReturnLifecycle>([
      [lifecycleKey("2026-01-01", "2026-01-31"), janReturn],
      [lifecycleKey("2026-02-01", "2026-02-28"), febReturn],
      [lifecycleKey("2026-03-01", "2026-03-31"), marReturn],
    ]);
    const coveringReturnId = makeCoveringReturnId(returns);

    const q1Start = "2026-01-01";
    const q1End = "2026-03-31";
    const coveringId = coveringReturnId(
      q1Start,
      q1End,
      returns.get(lifecycleKey(q1Start, q1End)) ?? null
    );

    expect(coveringId).toBe("ret-jan-2026");
    expect(isVatPeriodCompleted(undefined, coveringId !== null)).toBe(true);
  });

  it("returns null when a multi-month run has a gap in the middle", () => {
    const janReturn = makeLifecycle({ returnId: "ret-jan-2026", filed: true });
    const marReturn = makeLifecycle({ returnId: "ret-mar-2026", filed: true });
    const returns = new Map<string, ReturnLifecycle>([
      [lifecycleKey("2026-01-01", "2026-01-31"), janReturn],
      [lifecycleKey("2026-03-01", "2026-03-31"), marReturn],
    ]);
    const coveringReturnId = makeCoveringReturnId(returns);

    expect(coveringReturnId("2026-01-01", "2026-03-31", null)).toBeNull();
  });

  it("evaluates isVatPeriodCompleted from own return state when not covered", () => {
    const filedState = {
      id: "ret-1",
      period_end: "2026-03-31",
      status: "filed",
      fta_reference_number: "FTA-2026-Q1",
    };
    const filedWithoutRef = {
      id: "ret-2",
      period_end: "2026-03-31",
      status: "filed",
      fta_reference_number: null,
    };
    const draftState = {
      id: "ret-3",
      period_end: "2026-03-31",
      status: "draft",
      fta_reference_number: null,
    };

    expect(isVatPeriodCompleted(filedState, false)).toBe(true);
    expect(isVatPeriodCompleted(filedWithoutRef, false)).toBe(false);
    expect(isVatPeriodCompleted(draftState, false)).toBe(false);
    expect(isVatPeriodCompleted(undefined, false)).toBe(false);
    expect(isVatPeriodCompleted(undefined, true)).toBe(true);
  });
});
