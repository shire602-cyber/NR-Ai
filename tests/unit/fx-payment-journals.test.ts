// F07 — realised FX on foreign-currency receipts, hand-calculated.
// USD 1,000 invoice booked at 3.6725 → A/R AED 3,672.50 (VAT ignored: zero-rated sale).
import { describe, expect, it } from "vitest";
import { allocatePayment, buildPaymentJournalLines } from "../../server/services/invoice-lifecycle";
import { toBase } from "../../server/services/invoice-posting.service";

const ids = { bank: "BANK", ar: "AR", credit: "CREDIT", gain: "GAIN", loss: "LOSS" };
const net = (lines: { accountId: string; debit: number; credit: number }[]) =>
  Object.fromEntries(lines.map((l) => [l.accountId, Math.round((l.debit - l.credit) * 100) / 100]));

function receipt(amount: number, payRate: number) {
  const a = allocatePayment({ amount, remaining: 1000 });
  const built = buildPaymentJournalLines({
    appliedToReceivable: a.appliedToReceivable,
    customerCredit: a.customerCredit,
    invoiceRate: 3.6725,
    paymentRate: payRate,
    paymentAccountId: ids.bank,
    receivableAccountId: ids.ar,
    customerCreditAccountId: ids.credit,
    fxGainAccountId: ids.gain,
    fxLossAccountId: ids.loss,
    // Settles in full: the live caller clears the exact A/R residual on the ledger.
    receivableCreditAedOverride: 3672.5,
  });
  if (!built.ok) throw new Error(built.message);
  return built;
}

describe("F07 B: foreign receipts", () => {
  it("(a) full payment at 3.6800: bank 3,680.00, A/R cleared 3,672.50, FX gain 7.50", () => {
    const { lines, realisedFx } = receipt(1000, 3.68);
    expect(realisedFx).toBe(7.5);
    expect(net(lines)).toEqual({ BANK: 3680, AR: -3672.5, GAIN: -7.5 });
  });

  it("(T-472) USD 86.00 at 3.6725 posts the half-up bank leg 315.84, not float 315.83", () => {
    const built = buildPaymentJournalLines({
      appliedToReceivable: 86,
      customerCredit: 0,
      invoiceRate: 3.6725,
      paymentRate: 3.6725,
      paymentAccountId: ids.bank,
      receivableAccountId: ids.ar,
    });
    if (!built.ok) throw new Error(built.message);
    expect(built.realisedFx).toBe(0);
    expect(net(built.lines)).toEqual({ BANK: 315.84, AR: -315.84 });
  });

  it("(b) full payment at 3.6600: bank 3,660.00, A/R cleared 3,672.50, FX loss 12.50", () => {
    const { lines, realisedFx } = receipt(1000, 3.66);
    expect(realisedFx).toBe(-12.5);
    expect(net(lines)).toEqual({ BANK: 3660, AR: -3672.5, LOSS: 12.5 });
  });

  it("(c) USD 1,100 at 3.6800: A/R 3,672.50, FX gain 7.50, customer credit USD 100 = AED 368.00", () => {
    const { lines } = receipt(1100, 3.68);
    expect(net(lines)).toEqual({ BANK: 4048, AR: -3672.5, CREDIT: -368, GAIN: -7.5 });
  });

  it("(d) refund of the USD 100 credit at 3.6900 clears AED 368.00; cash 369.00; difference 1.00", () => {
    // Mirrors refundCustomerCredit: liability at the credit's booked rate, cash at the refund rate.
    const liab = toBase(10000, "3.68");
    const cash = toBase(10000, "3.69");
    expect(liab).toBe(36800);
    expect(cash).toBe(36900);
    expect(liab - cash).toBe(-100); // < 0 → debit FX loss 1.00 (fxLine in invoice-payment.service)
  });
});

describe("T-483 receivableResidualCapAed", () => {
  // EUR at 0.5: a EUR 0.01 payment converts to hu(0.5) = AED 0.01 on both bank and A/R.
  const build = (cap: number | null | undefined, applied = 0.01, credit = 0) =>
    buildPaymentJournalLines({
      appliedToReceivable: applied,
      customerCredit: credit,
      invoiceRate: 0.5,
      paymentRate: 0.5,
      paymentAccountId: ids.bank,
      receivableAccountId: ids.ar,
      customerCreditAccountId: ids.credit,
      fxGainAccountId: ids.gain,
      fxLossAccountId: ids.loss,
      receivableResidualCapAed: cap,
    });
  const ok = (r: ReturnType<typeof build>) => {
    if (!r.ok) throw new Error(r.message);
    return r;
  };

  it("no cap given: unchanged (A/R 0.01, no FX)", () => {
    const r = ok(build(undefined));
    expect(net(r.lines)).toEqual({ BANK: 0.01, AR: -0.01 });
    expect(r.realisedFx).toBe(0);
  });

  it("residual 0: A/R stays as a zero-base (foreign-only) leg, the 0.01 goes to FX gain", () => {
    const r = ok(build(0));
    expect(r.realisedFx).toBe(0.01);
    expect(net(r.lines)).toEqual({ BANK: 0.01, AR: 0, GAIN: -0.01 });
    expect(r.lines.find((l) => l.accountId === ids.ar)).toMatchObject({ debit: 0, credit: 0 });
  });

  it("a negative residual is treated as 0", () => {
    expect(ok(build(-0.01)).realisedFx).toBe(0.01);
  });

  it("cap binds at a positive amount (A/R 0.03 vs residual 0.02, FX gain 0.01)", () => {
    // EUR 0.06 at 0.5 -> A/R 0.03; the ledger holds only 0.02.
    const r = ok(build(0.02, 0.06));
    expect(net(r.lines)).toEqual({ BANK: 0.03, AR: -0.02, GAIN: -0.01 });
  });

  it("a residual above the computed credit never raises the A/R leg", () => {
    expect(net(ok(build(5)).lines)).toEqual({ BANK: 0.01, AR: -0.01 });
  });

  it("a shortfall above 5 fils is not rounding: no cap (no silent FX gain)", () => {
    // A/R would be 0.50 (EUR 1.00 at 0.5) against a residual of 0.
    const r = ok(build(0, 1));
    expect(net(r.lines)).toEqual({ BANK: 0.5, AR: -0.5 });
    expect(r.realisedFx).toBe(0);
    // exactly 5 fils still caps
    const edge = ok(build(0, 0.1));
    expect(net(edge.lines)).toEqual({ BANK: 0.05, AR: 0, GAIN: -0.05 });
  });
});
