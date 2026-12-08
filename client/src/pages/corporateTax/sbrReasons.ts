export type CtSbrIneligibleReason = "revenue_cap" | "prior_period_cap" | "sunset" | "qfzp";

export const SBR_REASON_KEYS: Record<CtSbrIneligibleReason, string> = {
  revenue_cap: "corporateTax.sbrReasonRevenueCap",
  prior_period_cap: "corporateTax.sbrReasonPriorPeriodCap",
  sunset: "corporateTax.sbrReasonSunset",
  qfzp: "corporateTax.sbrReasonQfzp",
};
