// C1 suppression: an opt-out recorded against a contact (and optionally the whole prospect) stops
// every channel and campaign. Opt-outs are append-only rows keyed by contact, prospect and the
// normalised email/phone, so a person who arrives again through another channel (or under another
// prospect) stays suppressed. `isSuppressed` is the one gate any future dispatcher must call.

import { eq, inArray, sql } from "drizzle-orm";
import { db, rowsFromResult } from "../../db";
import {
  growthProspectContacts,
  growthProspects,
  growthSuppressions,
} from "../../../shared/schema";
import { DomainError } from "../../errors";
import { normalizeEmail, normalizePhone } from "./prospect-match";

export type Tx = Parameters<Parameters<typeof db.transaction>[0]>[0];
type Exec = Tx | typeof db;

export interface ContactRef {
  id?: string | null;
  prospectId?: string | null;
  email?: string | null;
  phone?: string | null;
}

/** True when any suppression applies to this contact (by id, prospect, email or phone). */
export async function isSuppressed(ref: ContactRef, exec: Exec = db): Promise<boolean> {
  const email = normalizeEmail(ref.email);
  const phone = normalizePhone(ref.phone);
  const result = await exec.execute(sql`
    SELECT 1 AS hit WHERE
      ${
        ref.id
          ? sql`EXISTS (SELECT 1 FROM growth_prospect_contacts c
                        LEFT JOIN growth_prospects p ON p.id = c.prospect_id
                        WHERE c.id = ${ref.id}::uuid AND (c.suppressed_at IS NOT NULL OR p.suppressed_at IS NOT NULL))`
          : sql`FALSE`
      }
      OR ${
        ref.id
          ? sql`EXISTS (SELECT 1 FROM growth_suppressions s WHERE s.contact_id = ${ref.id}::uuid)`
          : sql`FALSE`
      }
      OR ${
        ref.prospectId
          ? sql`EXISTS (SELECT 1 FROM growth_suppressions s WHERE s.prospect_id = ${ref.prospectId}::uuid AND s.contact_id IS NULL)`
          : sql`FALSE`
      }
      OR ${
        email
          ? sql`EXISTS (SELECT 1 FROM growth_suppressions s WHERE s.email_normalized = ${email})`
          : sql`FALSE`
      }
      OR ${
        phone
          ? sql`EXISTS (SELECT 1 FROM growth_suppressions s WHERE s.phone_normalized = ${phone})`
          : sql`FALSE`
      }
    LIMIT 1`);
  return rowsFromResult(result).length > 0;
}

/** Bulk form for exports and dispatch batches: the subset of these contact ids that is suppressed. */
export async function suppressedContactIds(
  contactIds: string[],
  exec: Exec = db
): Promise<Set<string>> {
  if (contactIds.length === 0) return new Set();
  const out = new Set<string>();
  for (let i = 0; i < contactIds.length; i += 500) {
    const chunk = contactIds.slice(i, i + 500);
    const result = await exec.execute(sql`
      SELECT c.id FROM growth_prospect_contacts c
      JOIN growth_prospects p ON p.id = c.prospect_id
      WHERE c.id IN (${sql.join(
        chunk.map((id) => sql`${id}::uuid`),
        sql`, `
      )})
        AND (
          c.suppressed_at IS NOT NULL
          OR p.suppressed_at IS NOT NULL
          OR EXISTS (SELECT 1 FROM growth_suppressions s WHERE s.contact_id = c.id)
          OR EXISTS (SELECT 1 FROM growth_suppressions s WHERE s.prospect_id = c.prospect_id AND s.contact_id IS NULL)
          OR (c.email_normalized IS NOT NULL AND EXISTS (
                SELECT 1 FROM growth_suppressions s WHERE s.email_normalized = c.email_normalized))
          OR (c.phone_normalized IS NOT NULL AND EXISTS (
                SELECT 1 FROM growth_suppressions s WHERE s.phone_normalized = c.phone_normalized))
        )`);
    for (const r of rowsFromResult<{ id: string }>(result)) out.add(r.id);
  }
  return out;
}

/** Whether this email or phone has been opted out anywhere (used when a contact is created). */
export async function addressSuppressed(
  email: string | null,
  phone: string | null,
  exec: Exec = db
): Promise<boolean> {
  if (!email && !phone) return false;
  return isSuppressed({ email, phone }, exec);
}

export interface OptOutInput {
  contactId?: string;
  prospectId?: string;
  wholeProspect?: boolean;
  reason?: string | null;
  source: string;
  actor: string | null;
}

export interface OptOutResult {
  prospectId: string;
  suppressedContactIds: string[];
  prospectSuppressed: boolean;
}

/** Record an opt-out. Idempotent per (contact | prospect): a repeat adds no row. */
export async function recordOptOut(input: OptOutInput): Promise<OptOutResult> {
  return db.transaction(async (tx) => {
    let prospectId = input.prospectId ?? null;
    let contact: typeof growthProspectContacts.$inferSelect | null = null;
    if (input.contactId) {
      const [row] = await tx
        .select()
        .from(growthProspectContacts)
        .where(eq(growthProspectContacts.id, input.contactId))
        .limit(1);
      if (!row)
        throw new DomainError("GROWTH_CONTACT_NOT_FOUND", 404, undefined, "Contact not found");
      if (prospectId && prospectId !== row.prospectId) {
        throw new DomainError("GROWTH_CONTACT_NOT_FOUND", 404, undefined, "Contact not found");
      }
      contact = row;
      prospectId = row.prospectId;
    }
    if (!prospectId) {
      throw new DomainError("GROWTH_PROSPECT_NOT_FOUND", 404, undefined, "Prospect not found");
    }
    const [prospect] = await tx
      .select()
      .from(growthProspects)
      .where(eq(growthProspects.id, prospectId))
      .limit(1);
    if (!prospect) {
      throw new DomainError("GROWTH_PROSPECT_NOT_FOUND", 404, undefined, "Prospect not found");
    }
    const now = new Date();
    const suppressedIds = new Set<string>();

    const suppressContact = async (c: typeof growthProspectContacts.$inferSelect) => {
      const exists = await tx
        .select({ id: growthSuppressions.id })
        .from(growthSuppressions)
        .where(eq(growthSuppressions.contactId, c.id))
        .limit(1);
      if (exists.length === 0) {
        await tx.insert(growthSuppressions).values({
          contactId: c.id,
          prospectId: c.prospectId,
          emailNormalized: c.emailNormalized,
          phoneNormalized: c.phoneNormalized,
          scope: "all",
          reason: input.reason ?? null,
          source: input.source,
          createdBy: input.actor,
        });
      }
      // The same address on any other prospect is the same person: suppress it everywhere.
      const sameAddress = [
        ...(c.emailNormalized
          ? await tx
              .select()
              .from(growthProspectContacts)
              .where(eq(growthProspectContacts.emailNormalized, c.emailNormalized))
          : []),
        c,
      ];
      const ids = [...new Set(sameAddress.map((x) => x.id))];
      await tx
        .update(growthProspectContacts)
        .set({ suppressedAt: now, consentState: "opted_out" })
        .where(inArray(growthProspectContacts.id, ids));
      for (const id of ids) suppressedIds.add(id);
    };

    if (contact) await suppressContact(contact);

    let prospectSuppressed = false;
    if (input.wholeProspect || !contact) {
      const hasProspectRow = rowsFromResult(
        await tx.execute(
          sql`SELECT 1 FROM growth_suppressions WHERE prospect_id = ${prospectId}::uuid AND contact_id IS NULL LIMIT 1`
        )
      );
      if (hasProspectRow.length === 0) {
        await tx.insert(growthSuppressions).values({
          prospectId,
          scope: "all",
          reason: input.reason ?? null,
          source: input.source,
          createdBy: input.actor,
        });
      }
      const contacts = await tx
        .select()
        .from(growthProspectContacts)
        .where(eq(growthProspectContacts.prospectId, prospectId));
      for (const c of contacts) await suppressContact(c);
      await tx
        .update(growthProspects)
        .set({
          suppressedAt: prospect.suppressedAt ?? now,
          consentState: "opted_out",
          updatedAt: now,
        })
        .where(eq(growthProspects.id, prospectId));
      prospectSuppressed = true;
    } else {
      await recomputeProspectConsent(tx, prospectId);
    }
    return { prospectId, suppressedContactIds: [...suppressedIds], prospectSuppressed };
  });
}

/**
 * Prospect consent summary: opted_out when the prospect itself is suppressed, opted_in when at
 * least one contact consented and none is suppressed, otherwise none.
 */
export async function recomputeProspectConsent(tx: Tx, prospectId: string): Promise<void> {
  const [p] = await tx
    .select({ suppressedAt: growthProspects.suppressedAt })
    .from(growthProspects)
    .where(eq(growthProspects.id, prospectId))
    .limit(1);
  if (!p) return;
  const contacts = await tx
    .select({
      consentState: growthProspectContacts.consentState,
      suppressedAt: growthProspectContacts.suppressedAt,
    })
    .from(growthProspectContacts)
    .where(eq(growthProspectContacts.prospectId, prospectId));
  let state: "none" | "opted_in" | "opted_out" = "none";
  if (p.suppressedAt) state = "opted_out";
  else if (contacts.length > 0 && contacts.every((c) => c.suppressedAt)) state = "opted_out";
  else if (contacts.some((c) => c.consentState === "opted_in" && !c.suppressedAt)) {
    state = "opted_in";
  }
  await tx
    .update(growthProspects)
    .set({ consentState: state, updatedAt: new Date() })
    .where(eq(growthProspects.id, prospectId));
}
