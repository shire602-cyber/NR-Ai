/**
 * Firm MRR (monthly recurring revenue) normalisation (T-394).
 *
 * INTERIM DEFINITION (owner checklist item; revisit when the owner signs off the MRR definition):
 * MRR is the sum, over the firm's ACTIVE engagements, of each engagement fee converted to a
 * per-month figure by its billing cycle: monthly x1, quarterly /3, semi-annual /6, annual /12.
 * One-off / fixed-fee engagements and any cycle we cannot recognise are excluded (not recurring).
 * A missing cycle means "monthly" (the column default, and what recurring billing assumes).
 * The `engagements.monthly_fee` column holds the fee charged PER BILLING CYCLE (recurring billing
 * invoices the whole amount each cycle), despite its name.
 *
 * Arithmetic is integer fils. Every cycle is expressed as a whole number of twelfths of a year, so
 * a fee contributes fee x (12 / months) twelfths of a month exactly; the twelfths are summed across
 * rows and rounded half-up ONCE on the total (not per row) so quarterly /3 and annual /12 remainders
 * do not accumulate as rounding drift. BigInt keeps the x12 numerator safe beyond 2^53.
 *
 * Currency: `engagements` carries no currency column, so fees are AED by convention; there is
 * nothing to convert with fx.convert. If a currency column is ever added, convert each fee to AED
 * before calling this helper.
 */
import { toFils } from "../../../shared/money";

/** Months covered by one billing cycle, or null when the cycle is not recurring/recognised. */
export function cycleMonths(cycle: string | null | undefined): number | null {
  if (cycle == null || cycle.trim() === "") return 1;
  switch (
    cycle
      .trim()
      .toLowerCase()
      .replace(/[\s-]+/g, "_")
  ) {
    case "monthly":
      return 1;
    case "quarterly":
      return 3;
    case "semi_annual":
    case "semi_annually":
    case "semiannual":
    case "half_yearly":
      return 6;
    case "annual":
    case "annually":
    case "yearly":
      return 12;
    default:
      // one_off / fixed / unknown: not recurring revenue.
      return null;
  }
}

export interface MrrFeeInput {
  /** Fee per billing cycle in major units (AED). */
  fee: number | string | null | undefined;
  billingCycle: string | null | undefined;
}

/** Exact twelfth-of-a-month numerator for one row (0 when excluded). */
function twelfths(row: MrrFeeInput): bigint {
  const months = cycleMonths(row.billingCycle);
  if (months === null || row.fee == null) return 0n;
  const fee = Number(row.fee);
  if (!Number.isFinite(fee) || fee <= 0) return 0n;
  return BigInt(toFils(fee, { rounding: "halfUp" })) * BigInt(12 / months);
}

/** Total MRR in integer fils, rounded half-up once on the total. */
export function normaliseMrrFils(rows: Iterable<MrrFeeInput>): number {
  let total = 0n;
  for (const r of rows) total += twelfths(r);
  return Number((total + 6n) / 12n);
}

/** Total MRR in major units (AED), the figure the firm screens show. */
export function normaliseMrr(rows: Iterable<MrrFeeInput>): number {
  return normaliseMrrFils(rows) / 100;
}
