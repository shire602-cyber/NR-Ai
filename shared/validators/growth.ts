/**
 * Growth (C2) internal write contracts: NR platform admin only.
 *
 * Amounts are integer fils (never major units): `{ amountFils: 49000 }` is AED 490.00. Dates are
 * calendar dates (YYYY-MM-DD, Asia/Dubai).
 */
import { z } from "zod";
import { MAX_FILS } from "../money";

export const GROWTH_CLASSIFICATION_VALUES = [
  "production",
  "staff_demo",
  "sandbox",
  "internal_test",
] as const;

const zFilsInt = z.number().int().positive().max(MAX_FILS);
const zRef = z.string().trim().min(1).max(200);
const zIsoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");
const zId = z.string().uuid();

/** POST /api/internal/growth/companies/:companyId/classification */
export const growthClassificationSchema = z
  .object({
    classification: z.enum(GROWTH_CLASSIFICATION_VALUES),
    reason: z.string().trim().max(500).optional().nullable(),
  })
  .strict();
export type GrowthClassificationInput = z.output<typeof growthClassificationSchema>;

/** POST /api/internal/growth/payments/offline */
export const growthOfflinePaymentSchema = z
  .object({
    companyId: zId,
    amountFils: zFilsInt,
    reference: zRef,
    receivedDate: zIsoDate,
  })
  .strict();
export type GrowthOfflinePaymentInput = z.output<typeof growthOfflinePaymentSchema>;

/** POST /api/internal/growth/practice-agreements/payments */
export const growthPracticeAgreementSchema = z
  .object({
    agreementReference: zRef,
    firmId: zId.optional().nullable(),
    companyIds: z.array(zId).min(1).max(200),
    receivedDate: zIsoDate,
    amountFils: zFilsInt.optional().nullable(),
  })
  .strict();
export type GrowthPracticeAgreementInput = z.output<typeof growthPracticeAgreementSchema>;

/** POST /api/internal/growth/companies/:companyId/corrections */
export const growthCorrectionSchema = z
  .object({
    reference: zRef,
    reason: z.string().trim().min(3).max(500),
    effectiveDate: zIsoDate.optional(),
  })
  .strict();
export type GrowthCorrectionInput = z.output<typeof growthCorrectionSchema>;
