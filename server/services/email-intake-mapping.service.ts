// Sender -> client mapping conflict checks for email intake (T-119).
//
// client_email_sources is unique only on (firm_id, sender_email) and firm_id is the staff user's
// id, so two staff members could link one sender address to two different clients and the mail
// would land in whichever row came first. There is no migration to add a firm-wide constraint,
// so the routes check here before writing, and matchSenderToCompany refuses to route a sender
// that still maps to more than one client (legacy rows, or a race between two writers).
//
// Scope: only mappings to companies in the caller's firm client set (every client of the firm,
// whoever is assigned to it) are visible here. A mapping to a company outside that set is never
// a conflict and never revealed.

import { and, asc, eq, ne, sql } from "drizzle-orm";
import { db } from "../db";
import { clientEmailSources, companies, type ClientEmailSource } from "../../shared/schema";
import { firmClientCondition, type FirmContext } from "./firm/scope";
import { normalizeEmail, type EmailSourceRef } from "./email-intake";

/** Stable error code the conflict routes return (en/ar copy in serverErrors.json). */
export const EMAIL_SOURCE_CONFLICT = "EMAIL_SOURCE_CONFLICT";

const senderMatches = (senderEmail: string) =>
  sql`lower(btrim(${clientEmailSources.senderEmail})) = ${normalizeEmail(senderEmail)}`;

/**
 * Is `senderEmail` already mapped (by any staff member of the firm) to a client other than
 * `companyId`? `activeOnly` ignores paused mappings (used when reactivating one).
 */
export async function hasConflictingEmailSource(
  ctx: Pick<FirmContext, "firmId" | "isNr">,
  args: { senderEmail: string; companyId: string; activeOnly?: boolean }
): Promise<boolean> {
  const rows = await db
    .select({ id: clientEmailSources.id })
    .from(clientEmailSources)
    .innerJoin(companies, eq(companies.id, clientEmailSources.companyId))
    .where(
      and(
        senderMatches(args.senderEmail),
        ne(clientEmailSources.companyId, args.companyId),
        args.activeOnly ? eq(clientEmailSources.status, "active") : undefined,
        firmClientCondition(ctx.firmId, ctx.isNr)
      )
    )
    .limit(1);
  return rows.length > 0;
}

/**
 * An existing mapping of this sender to this client (the caller's own row first), so repeating
 * a mapping returns it instead of failing on the unique key or adding a duplicate.
 */
export async function findSameClientEmailSource(
  userId: string,
  args: { senderEmail: string; companyId: string }
): Promise<ClientEmailSource | undefined> {
  const rows = await db
    .select()
    .from(clientEmailSources)
    .where(and(senderMatches(args.senderEmail), eq(clientEmailSources.companyId, args.companyId)))
    .orderBy(
      sql`(${clientEmailSources.firmId} = ${userId}) desc`,
      asc(clientEmailSources.createdAt)
    )
    .limit(1);
  return rows[0];
}

/** Is the company a live client of the firm (whoever is assigned to it)? */
export async function isFirmClientCompany(
  ctx: Pick<FirmContext, "firmId" | "isNr">,
  companyId: string
): Promise<boolean> {
  const rows = await db
    .select({ id: companies.id })
    .from(companies)
    .where(and(eq(companies.id, companyId), firmClientCondition(ctx.firmId, ctx.isNr)))
    .limit(1);
  return rows.length > 0;
}

/**
 * Every active sender mapping to a live client of the firm. Routing decisions (and the
 * "ambiguous" check) use this firm-wide set, never a single staff member's accessible subset, so
 * a restricted staff member cannot see only one of two conflicting rows.
 */
export async function listFirmActiveSourceRefs(
  ctx: Pick<FirmContext, "firmId" | "isNr">
): Promise<EmailSourceRef[]> {
  const rows = await db
    .select({ s: clientEmailSources })
    .from(clientEmailSources)
    .innerJoin(companies, eq(companies.id, clientEmailSources.companyId))
    .where(and(eq(clientEmailSources.status, "active"), firmClientCondition(ctx.firmId, ctx.isNr)));
  return rows.map(({ s }) => ({
    id: s.id,
    companyId: s.companyId,
    firmId: s.firmId,
    senderEmail: s.senderEmail,
    status: s.status as EmailSourceRef["status"],
    requireDkimPass: s.requireDkimPass,
  }));
}
