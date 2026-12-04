import { describe, expect, it } from "vitest";
import {
  capApplyArBaseFils,
  maxResidualShortfallFils,
} from "../../server/services/invoice-ar-residual";
import { buildPaymentJournalLines } from "../../server/services/invoice-lifecycle";

describe("T-494 residual rounding bound", () => {
  it("is 5 fils plus half a fil per earlier settlement, capped at 100", () => {
    expect(maxResidualShortfallFils(0)).toBe(5);
    expect(maxResidualShortfallFils(12)).toBe(11);
    expect(maxResidualShortfallFils(13)).toBe(12);
    expect(maxResidualShortfallFils(1000)).toBe(100);
    expect(maxResidualShortfallFils(-3)).toBe(5);
  });

  it("customer-credit apply: capped at the residual within the bound, never beyond it", () => {
    const base = { settlesInFull: false, priorSettlements: 0 };
    expect(capApplyArBaseFils({ ...base, arBaseFils: 1, residualFils: 0 })).toBe(0);
    expect(capApplyArBaseFils({ ...base, arBaseFils: 1, residualFils: null })).toBe(1);
    expect(capApplyArBaseFils({ ...base, arBaseFils: 50, residualFils: 10 })).toBe(50);
    expect(
      capApplyArBaseFils({ ...base, arBaseFils: 50, residualFils: 10, priorSettlements: 80 })
    ).toBe(10);
  });

  it("customer-credit apply: the final application clears the exact residual", () => {
    const fin = { settlesInFull: true, priorSettlements: 0 };
    expect(capApplyArBaseFils({ ...fin, arBaseFils: 3, residualFils: 5 })).toBe(5);
    expect(capApplyArBaseFils({ ...fin, arBaseFils: 3, residualFils: 30 })).toBe(3);
  });

  it("payment builder takes a wider shortfall allowance when given one", () => {
    const args = {
      appliedToReceivable: 0.88,
      customerCredit: 0,
      invoiceRate: 0.5,
      paymentRate: 0.5,
      paymentAccountId: "bank",
      receivableAccountId: "ar",
      fxGainAccountId: "gain",
      fxLossAccountId: "loss",
      receivableResidualCapAed: 0.38,
    };
    const ar = (r: ReturnType<typeof buildPaymentJournalLines>) =>
      r.ok ? r.lines.find((l) => l.accountId === "ar")?.credit : null;
    expect(ar(buildPaymentJournalLines(args))).toBe(0.44);
    expect(ar(buildPaymentJournalLines({ ...args, receivableResidualMaxShortfallAed: 0.11 }))).toBe(
      0.38
    );
  });
});
