/**
 * Practice quote contracts (B1). Practice is an assisted sale with a configurable quote; there
 * is no published price and none of these shapes carries one. Validation messages are
 * "English | Arabic".
 */
import { z } from "zod";

const bi = (en: string, ar: string) => `${en} | ${ar}`;

export const PRACTICE_QUOTE_LOCALES = ["en", "ar"] as const;
export const PRACTICE_QUOTE_PAYERS = ["practice", "client", "split"] as const;
export const PRACTICE_QUOTE_STATUSES = [
  "requested",
  "quoted",
  "accepted",
  "declined",
  "expired",
] as const;
export const PRACTICE_ACCEPTANCE_CHANNELS = [
  "signed_order_form",
  "email_confirmation",
  "portal",
] as const;

const zCount = z.coerce.number().int().min(0).max(1_000_000);
const zOptText = (max: number) => z.string().trim().max(max).optional().nullable();

/** POST /api/public/practice-quotes (anonymous, honeypot + rate limited). */
export const publicPracticeQuoteSchema = z
  .object({
    requestId: z.string().uuid().optional(),
    firmName: z
      .string()
      .trim()
      .min(2, bi("Enter your firm name", "أدخل اسم مكتبك"))
      .max(200, bi("Firm name is too long", "اسم المكتب طويل جدًا")),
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
    phone: zOptText(32),
    language: z.enum(PRACTICE_QUOTE_LOCALES).default("en"),
    filesEstimate: zCount.optional().nullable(),
    seatsEstimate: zCount.optional().nullable(),
    payer: z.enum(PRACTICE_QUOTE_PAYERS).default("practice"),
    coveredEntities: zCount.optional().nullable(),
    migrationScope: zOptText(1000),
    documentAllowance: zCount.optional().nullable(),
    supportLevel: zOptText(60),
    renewalTerm: zOptText(60),
    notes: zOptText(2000),
    captchaToken: z.string().max(4096).optional(),
    /** Honeypot: hidden field a person never fills. */
    website: z.string().max(200).optional(),
  })
  .strict();
export type PublicPracticeQuoteInput = z.output<typeof publicPracticeQuoteSchema>;

/** POST /api/internal/practice-quotes/:id/assign */
export const practiceQuoteAssignSchema = z.object({ salesOwnerUserId: z.string().uuid() }).strict();

/**
 * POST /api/internal/practice-quotes/:id/quote: the terms sales offers. Deliberately no price:
 * commercial figures live in the signed order form, not in a public field.
 */
export const practiceQuoteTermsSchema = z
  .object({
    seats: zCount.optional().nullable(),
    files: zCount.optional().nullable(),
    payer: z.enum(PRACTICE_QUOTE_PAYERS).optional(),
    coveredEntities: zCount.optional().nullable(),
    migrationScope: zOptText(1000),
    documentAllowance: zCount.optional().nullable(),
    supportLevel: zOptText(60),
    renewalTerm: zOptText(60),
    validUntil: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .nullable(),
    notes: zOptText(2000),
  })
  .strict();
export type PracticeQuoteTermsInput = z.output<typeof practiceQuoteTermsSchema>;

/** POST /api/internal/practice-quotes/:id/accept (recorded by NR sales from the signed order). */
export const practiceQuoteAcceptSchema = z
  .object({
    acceptedByName: z.string().trim().min(2).max(120),
    acceptedByEmail: z.string().trim().email().max(254),
    acceptedVia: z.enum(PRACTICE_ACCEPTANCE_CHANNELS),
    startsOn: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .nullable(),
    renewsOn: z
      .string()
      .regex(/^\d{4}-\d{2}-\d{2}$/)
      .optional()
      .nullable(),
    /** The practice firm this commercial engagement is for, when it already exists. */
    firmId: z.string().uuid().optional().nullable(),
  })
  .strict();
export type PracticeQuoteAcceptInput = z.output<typeof practiceQuoteAcceptSchema>;

export const practiceQuoteDeclineSchema = z.object({ reason: zOptText(500) }).strict();
