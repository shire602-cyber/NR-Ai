/**
 * Growth (C1) prospect write contracts: internal NR admin routes and the public enquiry form.
 *
 * Prospects are legal entities; an email is a contact attribute, never an identity. Stage values
 * `payment_cleared` and `activated` are derived from the C2 ledger and can never be set by hand.
 */
import { z } from "zod";

export const PROSPECT_SOURCES = [
  "abc_crm",
  "nr_referral",
  "practice_referral",
  "funnelloop",
  "inbound_form",
  "direct",
  "csv_import",
] as const;
export type ProspectSource = (typeof PROSPECT_SOURCES)[number];

export const PROSPECT_STAGES = [
  "new",
  "qualified",
  "demo_held",
  "scoped",
  "accepted",
  "payment_cleared",
  "activated",
  "lost",
] as const;
export type ProspectStage = (typeof PROSPECT_STAGES)[number];

/** Stages a person may set. payment_cleared / activated come only from the C2 ledger. */
export const MANUAL_PROSPECT_STAGES = [
  "new",
  "qualified",
  "demo_held",
  "scoped",
  "accepted",
  "lost",
] as const;

export const DERIVED_PROSPECT_STAGES = ["payment_cleared", "activated"] as const;

export const PROSPECT_LANGUAGES = ["en", "ar"] as const;

const zId = z.string().uuid();
const zOptText = (max: number) => z.string().trim().max(max).optional().nullable();
const zDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD");

/** Bilingual validation message: English first, Arabic second. */
const bi = (en: string, ar: string) => `${en} | ${ar}`;

/** POST /api/internal/growth/prospects/:id/stage */
export const prospectStageSchema = z
  .object({
    stage: z.enum(MANUAL_PROSPECT_STAGES),
    lossReason: zOptText(500),
    note: zOptText(500),
  })
  .strict();
export type ProspectStageInput = z.output<typeof prospectStageSchema>;

/** POST /api/internal/growth/prospects/:id/assign */
export const prospectAssignSchema = z
  .object({
    ownerUserId: zId.optional().nullable(),
    nextAction: zOptText(300),
    nextActionDue: zDate.optional().nullable(),
  })
  .strict();
export type ProspectAssignInput = z.output<typeof prospectAssignSchema>;

/** POST /api/internal/growth/prospects/:id/link-company */
export const prospectLinkCompanySchema = z.object({ linkedCompanyId: zId }).strict();
export type ProspectLinkCompanyInput = z.output<typeof prospectLinkCompanySchema>;

/** POST /api/internal/growth/review-queue/:id/resolve */
export const prospectReviewResolveSchema = z
  .object({
    decision: z.enum(["merge", "keep_separate"]),
    note: zOptText(500),
  })
  .strict();
export type ProspectReviewResolveInput = z.output<typeof prospectReviewResolveSchema>;

/** POST /api/internal/growth/prospects/:id/opt-out and .../contacts/:contactId/opt-out */
export const prospectOptOutSchema = z
  .object({
    reason: zOptText(300),
    /** Also suppress the whole prospect (every contact), not just the one contact. */
    wholeProspect: z.boolean().optional(),
  })
  .strict();
export type ProspectOptOutInput = z.output<typeof prospectOptOutSchema>;

/** POST /api/internal/growth/prospects/import/preview | commit | reconcile */
export const prospectCsvImportSchema = z
  .object({
    csv: z.string().min(1).max(900_000),
    /** Channel for rows without their own `source` column. */
    source: z
      .enum(["csv_import", "abc_crm", "funnelloop", "nr_referral", "practice_referral"])
      .optional(),
  })
  .strict();
export type ProspectCsvImportInput = z.output<typeof prospectCsvImportSchema>;

/** POST /api/public/enquiries (anonymous, honeypot + rate limited). */
export const publicEnquirySchema = z
  .object({
    requestId: z.string().uuid().optional(),
    companyName: z
      .string()
      .trim()
      .min(2, bi("Enter your company name", "أدخل اسم شركتك"))
      .max(200, bi("Company name is too long", "اسم الشركة طويل جدًا")),
    contactName: z
      .string()
      .trim()
      .min(2, bi("Enter your name", "أدخل اسمك"))
      .max(120, bi("Name is too long", "الاسم طويل جدًا")),
    email: z
      .string()
      .trim()
      .email(bi("Enter a valid email address", "أدخل بريدًا إلكترونيًا صالحًا"))
      .max(254, bi("Email is too long", "البريد الإلكتروني طويل جدًا")),
    phone: z
      .string()
      .trim()
      .max(32, bi("Phone number is too long", "رقم الهاتف طويل جدًا"))
      .optional()
      .nullable(),
    jurisdiction: z.string().trim().max(80).optional().nullable(),
    licenceId: z.string().trim().max(60).optional().nullable(),
    trn: z.string().trim().max(32).optional().nullable(),
    currentSoftware: z.string().trim().max(120).optional().nullable(),
    sizeBand: z.string().trim().max(60).optional().nullable(),
    message: z.string().trim().max(2000).optional().nullable(),
    language: z.enum(PROSPECT_LANGUAGES).optional(),
    /** Unticked or absent: no marketing consent is stored. */
    marketingConsent: z.boolean().optional(),
    partnerRef: z.string().trim().max(80).optional().nullable(),
    captchaToken: z.string().max(4096).optional(),
    /** Honeypot: hidden field a person never fills. */
    website: z.string().max(200).optional(),
  })
  .strict();
export type PublicEnquiryInput = z.output<typeof publicEnquirySchema>;

/** Query filters for GET /api/internal/growth/prospects */
export const prospectListQuerySchema = z.object({
  owner: z.union([zId, z.literal("unassigned")]).optional(),
  stage: z.enum(PROSPECT_STAGES).optional(),
  source: z.enum(PROSPECT_SOURCES).optional(),
  /** "today": the daily queue = next action due on or before today (Asia/Dubai), not lost. */
  due: z.literal("today").optional(),
  q: z.string().trim().max(100).optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).optional(),
});
export type ProspectListQuery = z.output<typeof prospectListQuerySchema>;
