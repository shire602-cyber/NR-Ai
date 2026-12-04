/**
 * Single billing-cycle mapping for firm engagements (T-431).
 *
 * Both MRR normalisation (`mrr.ts`) and recurring billing (`billing.service.ts` `advance()`) read
 * the cycle through this module, so a cycle that bills every N months is also counted as 1/N of a
 * month of recurring revenue. Do not add a second cycle table elsewhere.
 */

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

/**
 * Frequency name for `advanceRunDate` (shared/recurrence-date.ts) for a billing cycle. A cycle that
 * is not recurring/recognised advances monthly, as recurring billing always has.
 */
export function cycleFrequency(
  cycle: string | null | undefined
): "monthly" | "quarterly" | "semiannual" | "yearly" {
  switch (cycleMonths(cycle)) {
    case 3:
      return "quarterly";
    case 6:
      return "semiannual";
    case 12:
      return "yearly";
    default:
      return "monthly";
  }
}
