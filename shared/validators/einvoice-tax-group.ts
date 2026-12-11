/**
 * #478: body contracts for registered VAT tax-group evidence (server routes and client form).
 * Pure zod; the group TRN is a format check only, no FTA lookup exists.
 */
import { z } from "zod";
import { validateUaeTrn } from "../uae-trn";
import { zDateIn, zText, zUuid } from "./primitives";

const groupTrn = z
  .string()
  .refine((v) => validateUaeTrn(v).valid, { message: "Enter the 15-digit VAT group TRN" })
  .transform((v) => validateUaeTrn(v).trn as string);

const day = zDateIn({ min: "2017-01-01", maxDaysAhead: 3660 });

export const taxGroupMembershipBody = z
  .object({
    /** Omit or null for the company itself (the seller); a contact id for the buyer. */
    contactId: zUuid.nullish().transform((v) => v ?? null),
    groupTrn,
    effectiveFrom: day,
    effectiveTo: day.nullish().transform((v) => v ?? null),
    /** FTA registration certificate or group registration reference: required audit evidence. */
    evidenceRef: zText(200, { min: 1 }),
  })
  .strict()
  .refine((b) => !b.effectiveTo || b.effectiveTo >= b.effectiveFrom, {
    message: "End date cannot be before the start date",
    path: ["effectiveTo"],
  });
export type TaxGroupMembershipBody = z.infer<typeof taxGroupMembershipBody>;

export const taxGroupEndBody = z.object({ effectiveTo: day }).strict();
export type TaxGroupEndBody = z.infer<typeof taxGroupEndBody>;
