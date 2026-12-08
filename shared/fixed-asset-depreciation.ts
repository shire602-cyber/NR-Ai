/**
 * Pure monthly depreciation for the Reports depreciation schedule (T-691). Integer fils, no I/O.
 *
 * This is a line-for-line copy of `depreciationFor` in server/services/fixed-assets/calc.ts (the
 * rule the depreciation run posts), kept in `shared/` because client code must not import from
 * `server/`. `tests/unit/t691-depreciation-parity.test.ts` runs both over a generated corpus and
 * fails if they ever disagree: change the two files together.
 *
 * Straight line follows a fixed schedule: monthly = depreciable base / life months (rounded half
 * up); the acquisition month is prorated by days held; every later month posts the same monthly
 * amount; the month that ends the useful life takes the exact remainder.
 */

export type DepMethod = "straight_line" | "declining_balance";

export interface AssetCalcInput {
  costFils: number;
  salvageFils: number;
  revaluationFils?: number;
  impairmentFils?: number;
  usefulLifeYears: number | null;
  method: DepMethod | string | null;
  purchaseDate: string; // YYYY-MM-DD
  accumulatedFils: number;
  isDepreciable: boolean;
  rebased?: boolean;
}

export interface DepreciationCalc {
  amountFils: number;
  prorationFactor: number;
  skipped: boolean;
  skipReason?: "NON_DEPRECIABLE" | "NO_USEFUL_LIFE" | "PREDATES_ACQUISITION" | "FULLY_DEPRECIATED";
  newAccumulatedFils: number;
  newNetBookValueFils: number;
  fullyDepreciated: boolean;
}

const daysInMonth = (y: number, m: number) => new Date(Date.UTC(y, m, 0)).getUTCDate();

function parts(iso: string): { y: number; m: number; d: number } {
  const [y, m, d] = iso.slice(0, 10).split("-").map(Number);
  return { y, m, d };
}

/** totalFils * part / whole, rounded half away from zero (same as inventory costing `prorate`). */
function prorate(totalFils: number, part: number, whole: number): number {
  if (whole === 0) return 0;
  if (part === whole) return totalFils;
  const neg = (totalFils < 0 !== part < 0) !== whole < 0;
  const n = BigInt(Math.abs(totalFils)) * BigInt(Math.abs(part));
  const d = BigInt(Math.abs(whole));
  const q = (n * 2n + d) / (2n * d);
  const v = Number(q);
  return neg ? -v : v;
}

export function carryingFils(a: AssetCalcInput): number {
  return a.costFils + (a.revaluationFils ?? 0) - a.accumulatedFils - (a.impairmentFils ?? 0);
}

export function depreciationFor(a: AssetCalcInput, year: number, month: number): DepreciationCalc {
  const nbv = carryingFils(a);
  const base = (skipReason: DepreciationCalc["skipReason"]): DepreciationCalc => ({
    amountFils: 0,
    prorationFactor: 1,
    skipped: true,
    skipReason,
    newAccumulatedFils: a.accumulatedFils,
    newNetBookValueFils: nbv,
    fullyDepreciated: skipReason === "FULLY_DEPRECIATED",
  });
  if (!a.isDepreciable) return base("NON_DEPRECIABLE");
  if (!a.usefulLifeYears || a.usefulLifeYears <= 0) return base("NO_USEFUL_LIFE");
  const p = parts(a.purchaseDate);
  const elapsed = (year - p.y) * 12 + (month - p.m);
  if (elapsed < 0) return base("PREDATES_ACQUISITION");
  const remaining = Math.max(0, nbv - a.salvageFils);
  if (remaining <= 0) return base("FULLY_DEPRECIATED");

  const totalMonths = a.usefulLifeYears * 12;
  const dim = daysInMonth(year, month);
  const firstPartial = p.d > 1;
  const heldDays = dim - p.d + 1;
  const prorationFactor = elapsed === 0 && firstPartial ? heldDays / dim : 1;
  let amount: number;
  if (a.method === "declining_balance") {
    const monthly = prorate(nbv, 2, a.usefulLifeYears * 12);
    amount = elapsed === 0 && firstPartial ? prorate(monthly, heldDays, dim) : monthly;
    if (elapsed >= totalMonths - (firstPartial ? 0 : 1)) amount = remaining;
  } else {
    const lastMonth = firstPartial ? totalMonths : totalMonths - 1;
    const rebased =
      a.rebased === true || (a.revaluationFils ?? 0) !== 0 || (a.impairmentFils ?? 0) !== 0;
    if (elapsed >= lastMonth) amount = remaining;
    else if (rebased && elapsed > 0) {
      // Revised carrying amount over the remaining useful life (this month included).
      amount = prorate(remaining, 1, lastMonth - elapsed + 1);
    } else {
      const depreciable =
        a.costFils + (a.revaluationFils ?? 0) - (a.impairmentFils ?? 0) - a.salvageFils;
      const monthly = prorate(depreciable, 1, totalMonths);
      if (elapsed === 0 && firstPartial) amount = prorate(monthly, heldDays, dim);
      else amount = monthly;
    }
  }
  amount = Math.max(0, Math.min(amount, remaining));
  const newAcc = a.accumulatedFils + amount;
  return {
    amountFils: amount,
    prorationFactor,
    skipped: amount === 0,
    skipReason: amount === 0 ? "FULLY_DEPRECIATED" : undefined,
    newAccumulatedFils: newAcc,
    newNetBookValueFils: nbv - amount,
    fullyDepreciated: remaining - amount <= 0,
  };
}
