/**
 * B3 migration factory request bodies (strictBody). Money arrives as AED decimal strings and is
 * converted to integer fils here, once, through shared/money.ts.
 */
import { z } from "zod";
import { tryToFils } from "../money";
import {
  AVAILABLE_MIGRATION_SCOPES,
  MIGRATION_FILE_TYPES,
  MIGRATION_RESOLUTION_ACTIONS,
} from "../migration-factory";
import { zDate, zText, zUuid } from "./primitives";

const MAX_CSV = 900_000;

export const zMigrationFileType = z.enum(MIGRATION_FILE_TYPES);

/** An AED amount ("1250.00" or a number with at most 2 decimals) -> integer fils. */
const zAedFils = z.union([z.string().trim().min(1), z.number()]).transform((v, ctx) => {
  const text = typeof v === "string" ? v.replace(/,/g, "") : v;
  const fils = tryToFils(text);
  if (fils === null || fils < 0) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: "Must be an AED amount like 1250.00" });
    return z.NEVER;
  }
  return fils;
});

const zHours = z.number().min(0).max(10_000);

/** canonical field -> header of the customer's file */
export const zColumnMapping = z.record(z.string().min(1).max(60), z.string().min(1).max(200));

export const createMigrationBatchBody = z
  .object({
    scope: z.enum(["opening_balances", "balances_ar_ap", "historical"]),
    sourceName: zText(80).default("generic"),
    cutOverDate: zDate,
    estimatedHours: zHours,
    implementationOwnerUserId: zUuid.optional().nullable(),
  })
  .strict();

export const previewMigrationFileBody = z
  .object({
    fileType: zMigrationFileType,
    csv: z.string().min(1, "The file is empty").max(MAX_CSV, "File too large; split it"),
    sourceName: zText(80).default("generic"),
    cutOverDate: zDate,
    mapping: zColumnMapping.optional(),
  })
  .strict();

export const uploadMigrationFileBody = z
  .object({
    csv: z.string().min(1, "The file is empty").max(MAX_CSV, "File too large; split it"),
    fileName: zText(255).optional().nullable(),
    mapping: zColumnMapping.optional(),
    saveTemplate: z.boolean().optional(),
  })
  .strict();

export const resolveMigrationRowBody = z
  .object({
    action: z.enum(MIGRATION_RESOLUTION_ACTIONS),
    accountCode: zText(40).optional(),
  })
  .strict()
  .refine((b) => b.action !== "map_account" || !!b.accountCode, {
    message: "Choose the account to use",
    path: ["accountCode"],
  });

export const signMigrationControlsBody = z
  .object({
    tbDebit: zAedFils.optional().nullable(),
    tbCredit: zAedFils.optional().nullable(),
    ar: zAedFils.optional().nullable(),
    ap: zAedFils.optional().nullable(),
    stockValue: zAedFils.optional().nullable(),
    signedBy: zText(200),
    signedOn: zDate,
    evidenceRef: zText(300).optional().nullable(),
  })
  .strict();

export const reverseMigrationBody = z.object({ reason: zText(500) }).strict();

export const completeMigrationBody = z
  .object({
    actualHours: zHours,
    waitHours: zHours,
    implementationOwnerUserId: zUuid.optional().nullable(),
  })
  .strict();

export const saveMigrationTemplateBody = z
  .object({
    sourceName: zText(80),
    fileType: zMigrationFileType,
    mapping: zColumnMapping,
  })
  .strict();

export const listMigrationRowsQuery = z.object({
  fileType: zMigrationFileType.optional(),
  status: z.enum(["valid", "unresolved", "excluded", "duplicate", "posted", "reversed"]).optional(),
  limit: z.coerce.number().int().min(1).max(500).default(100),
  offset: z.coerce.number().int().min(0).default(0),
});

export { AVAILABLE_MIGRATION_SCOPES };
