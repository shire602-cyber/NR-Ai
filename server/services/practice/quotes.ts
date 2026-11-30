/**
 * Practice quote requests (B1).
 *
 * Practice is an assisted sale: a public, bilingual request is persisted, a sales owner is
 * assigned, and a confirmation is staged in the durable outbox (nothing is sent here; a provider
 * delivers it later, and a suppressed address is never staged). Sales records quote terms and
 * the customer's acceptance. Acceptance creates a commercial engagement that is separate from
 * client access: it has no link to firm_client_links, firm_company_grants or any company, so
 * buying Practice grants no access to any financial record.
 */
import { randomBytes } from "node:crypto";
import { and, desc, eq, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import { db } from "../../db";
import { DomainError } from "../../errors";
import {
  firms,
  practiceCommercialEngagements,
  practiceQuoteRequests,
  users,
  type PracticeQuoteRequest,
} from "../../../shared/schema";
import type {
  PracticeQuoteAcceptInput,
  PracticeQuoteTermsInput,
  PublicPracticeQuoteInput,
} from "../../../shared/validators/practice-quotes";
import { enqueueEmail } from "../../outbox";
import { escapeHtml } from "../email-layout";
import { ingestTouch } from "../growth/prospects";
import { addressSuppressed } from "../growth/prospect-suppression";

export const PRACTICE_QUOTE_CONFIRMATION_CATEGORY = "practice_quote_confirmation";
const OPEN_STATUSES = ["requested", "quoted"] as const;

function newReference(): string {
  return `PQ-${randomBytes(5).toString("hex").toUpperCase()}`;
}

/**
 * The staff member who owns a new request: an explicit PRACTICE_SALES_OWNER_EMAIL when it names
 * an account, otherwise the NR staff member (platform admin or NR firm role) with the fewest
 * open requests. Null when nobody qualifies; the request then waits in the unassigned queue.
 */
export async function pickSalesOwner(exec: Pick<typeof db, "select"> = db): Promise<string | null> {
  const preferred = process.env.PRACTICE_SALES_OWNER_EMAIL?.trim().toLowerCase();
  if (preferred) {
    const [row] = await exec
      .select({ id: users.id })
      .from(users)
      .where(sql`lower(${users.email}) = ${preferred}`);
    if (row) return row.id;
  }
  const open = sql<number>`(select count(*) from practice_quote_requests q
    where q.sales_owner_user_id = ${users.id} and q.status in ('requested', 'quoted'))`;
  const [row] = await exec
    .select({ id: users.id })
    .from(users)
    .where(
      and(
        ne(users.userType, "client_portal"),
        or(eq(users.isAdmin, true), isNotNull(users.firmRole))
      )
    )
    .orderBy(open, users.id)
    .limit(1);
  return row?.id ?? null;
}

const CONFIRMATION_COPY = {
  en: {
    subject: (ref: string) => `We received your Practice quote request (${ref})`,
    lines: (name: string, ref: string) => [
      `Dear ${name},`,
      `Thank you for asking about Muhasib for your practice. Your reference is ${ref}.`,
      "A member of our team will contact you to confirm the scope, then send you a quote. Practice is quoted for each firm; nothing is charged by this request, and it gives no one access to any client books.",
    ],
  },
  ar: {
    subject: (ref: string) => `استلمنا طلب عرض السعر لحزمة المكاتب (${ref})`,
    lines: (name: string, ref: string) => [
      `السيد/السيدة ${name}،`,
      `شكرًا لاهتمامكم بمحاسب لمكتبكم. الرقم المرجعي لطلبكم هو ${ref}.`,
      "سيتواصل معكم أحد أعضاء فريقنا لتأكيد النطاق ثم يرسل لكم عرض السعر. تُسعَّر حزمة المكاتب لكل مكتب على حدة، ولا يترتب على هذا الطلب أي رسوم ولا يمنح أحدًا أي صلاحية على دفاتر العملاء.",
    ],
  },
} as const;

/** Both languages, the visitor's own first, so a forwarded copy still reads for the next person. */
export function renderConfirmation(locale: "en" | "ar", name: string, reference: string) {
  const first = locale;
  const second = locale === "en" ? "ar" : "en";
  const block = (lang: "en" | "ar") => {
    const c = CONFIRMATION_COPY[lang];
    return { lang, subject: c.subject(reference), lines: c.lines(name, reference) };
  };
  const a = block(first);
  const b = block(second);
  const html = [a, b]
    .map(
      (m) =>
        `<div dir="${m.lang === "ar" ? "rtl" : "ltr"}" lang="${m.lang}" style="text-align:start">${m.lines
          .map((l) => `<p>${escapeHtml(l)}</p>`)
          .join("")}</div>`
    )
    .join('<hr style="border:0;border-top:1px solid #ddd">');
  const text = [a, b].map((m) => m.lines.join("\n")).join("\n\n---\n\n");
  return { subject: a.subject, html, text };
}

export interface CreatedQuoteRequest {
  id: string;
  reference: string;
  salesAssigned: boolean;
  duplicate: boolean;
}

export async function createPracticeQuoteRequest(
  input: PublicPracticeQuoteInput,
  requestKey: string
): Promise<CreatedQuoteRequest> {
  const [replay] = await db
    .select()
    .from(practiceQuoteRequests)
    .where(eq(practiceQuoteRequests.requestKey, requestKey));
  if (replay) {
    return {
      id: replay.id,
      reference: replay.reference,
      salesAssigned: !!replay.salesOwnerUserId,
      duplicate: true,
    };
  }
  const email = input.email.trim().toLowerCase();
  // The prospect trail (dedupe, touches, consent) is the growth system's; we only point at it.
  const touch = await ingestTouch({
    source: "inbound_form",
    externalId: `practice-quote:${requestKey}`,
    legalName: input.firmName,
    language: input.language,
    contact: {
      fullName: input.contactName,
      email,
      phone: input.phone ?? null,
      language: input.language,
      role: "practice",
      marketingConsent: false,
    },
    payload: {
      kind: "practice_quote",
      firm_name: input.firmName,
      contact_email: email,
      files_estimate: input.filesEstimate ?? null,
      seats_estimate: input.seatsEstimate ?? null,
    },
  });
  const reference = newReference();
  const created = await db.transaction(async (tx) => {
    const owner = await pickSalesOwner(tx);
    const [row] = await tx
      .insert(practiceQuoteRequests)
      .values({
        reference,
        requestKey,
        prospectId: touch.prospectId,
        locale: input.language,
        firmName: input.firmName,
        contactName: input.contactName,
        contactEmail: email,
        contactPhone: input.phone ?? null,
        filesEstimate: input.filesEstimate ?? null,
        seatsEstimate: input.seatsEstimate ?? null,
        payer: input.payer,
        coveredEntities: input.coveredEntities ?? null,
        migrationScope: input.migrationScope ?? null,
        documentAllowance: input.documentAllowance ?? null,
        supportLevel: input.supportLevel ?? null,
        renewalTerm: input.renewalTerm ?? null,
        notes: input.notes ?? null,
        salesOwnerUserId: owner,
        salesAssignedAt: owner ? new Date() : null,
      })
      .onConflictDoNothing({ target: practiceQuoteRequests.requestKey })
      .returning();
    return row ?? null;
  });
  if (!created) {
    const [winner] = await db
      .select()
      .from(practiceQuoteRequests)
      .where(eq(practiceQuoteRequests.requestKey, requestKey));
    return {
      id: winner.id,
      reference: winner.reference,
      salesAssigned: !!winner.salesOwnerUserId,
      duplicate: true,
    };
  }
  // Stage the confirmation. A suppressed address is never staged; a provider failure or a missing
  // provider never loses the request (it is already stored).
  if (!(await addressSuppressed(email, input.phone ?? null))) {
    try {
      const mail = renderConfirmation(input.language, input.contactName, reference);
      const staged = await enqueueEmail({
        to: email,
        subject: mail.subject,
        html: mail.html,
        text: mail.text,
        category: PRACTICE_QUOTE_CONFIRMATION_CATEGORY,
        relatedEntityType: "practice_quote_request",
        relatedEntityId: created.id,
        idempotencyKey: `practice-quote-confirmation:${created.id}`,
      });
      await db
        .update(practiceQuoteRequests)
        .set({ confirmationOutboxId: staged.id })
        .where(eq(practiceQuoteRequests.id, created.id));
    } catch {
      // Stored but not staged: sales sees it without a confirmation id and can resend.
    }
  }
  return {
    id: created.id,
    reference,
    salesAssigned: !!created.salesOwnerUserId,
    duplicate: false,
  };
}

// ─── Internal (NR sales) ─────────────────────────────────────────────────────

export async function listPracticeQuoteRequests(filter: {
  status?: string;
  owner?: string | "unassigned";
}) {
  return db
    .select()
    .from(practiceQuoteRequests)
    .where(
      and(
        filter.status ? eq(practiceQuoteRequests.status, filter.status) : undefined,
        filter.owner === "unassigned"
          ? sql`${practiceQuoteRequests.salesOwnerUserId} is null`
          : filter.owner
            ? eq(practiceQuoteRequests.salesOwnerUserId, filter.owner)
            : undefined
      )
    )
    .orderBy(desc(practiceQuoteRequests.createdAt))
    .limit(200);
}

async function loadOpen(id: string, tx: Pick<typeof db, "select">, statuses: readonly string[]) {
  const [row] = await tx
    .select()
    .from(practiceQuoteRequests)
    .where(eq(practiceQuoteRequests.id, id))
    .for("update");
  if (!row) throw new DomainError("PRACTICE_QUOTE_NOT_FOUND", 404);
  if (!statuses.includes(row.status)) {
    throw new DomainError("PRACTICE_QUOTE_STATE", 409, { status: row.status });
  }
  return row;
}

export async function assignPracticeQuoteOwner(id: string, salesOwnerUserId: string) {
  return db.transaction(async (tx) => {
    await loadOpen(id, tx, OPEN_STATUSES);
    const [owner] = await tx
      .select({ id: users.id, isAdmin: users.isAdmin, firmRole: users.firmRole })
      .from(users)
      .where(and(eq(users.id, salesOwnerUserId), ne(users.userType, "client_portal")));
    if (!owner || (!owner.isAdmin && !owner.firmRole)) {
      throw new DomainError("PRACTICE_SALES_OWNER_INVALID", 400);
    }
    const [row] = await tx
      .update(practiceQuoteRequests)
      .set({ salesOwnerUserId, salesAssignedAt: new Date(), updatedAt: new Date() })
      .where(eq(practiceQuoteRequests.id, id))
      .returning();
    return row;
  });
}

export async function recordPracticeQuote(
  id: string,
  terms: PracticeQuoteTermsInput,
  actorId: string
): Promise<PracticeQuoteRequest> {
  return db.transaction(async (tx) => {
    await loadOpen(id, tx, OPEN_STATUSES);
    const [row] = await tx
      .update(practiceQuoteRequests)
      .set({
        status: "quoted",
        quotedTerms: terms as Record<string, unknown>,
        quotedBy: actorId,
        quotedAt: new Date(),
        updatedAt: new Date(),
      })
      .where(eq(practiceQuoteRequests.id, id))
      .returning();
    return row;
  });
}

/**
 * Record the customer's acceptance and create the commercial engagement. No access is created:
 * nothing here touches firm_client_links, grants, assignments or any company.
 */
export async function acceptPracticeQuote(
  id: string,
  input: PracticeQuoteAcceptInput,
  actorId: string
) {
  return db.transaction(async (tx) => {
    const quote = await loadOpen(id, tx, ["quoted"]);
    if (input.firmId) {
      const [firm] = await tx
        .select({ id: firms.id })
        .from(firms)
        .where(eq(firms.id, input.firmId));
      if (!firm) throw new DomainError("FIRM_NOT_FOUND", 404);
    }
    const [engagement] = await tx
      .insert(practiceCommercialEngagements)
      .values({
        quoteId: quote.id,
        firmId: input.firmId ?? null,
        terms: (quote.quotedTerms ?? {}) as Record<string, unknown>,
        acceptedByName: input.acceptedByName,
        acceptedByEmail: input.acceptedByEmail.toLowerCase(),
        acceptedVia: input.acceptedVia,
        recordedBy: actorId,
        startsOn: input.startsOn ?? null,
        renewsOn: input.renewsOn ?? null,
      })
      .returning();
    await tx
      .update(practiceQuoteRequests)
      .set({ status: "accepted", decidedAt: new Date(), updatedAt: new Date() })
      .where(eq(practiceQuoteRequests.id, id));
    return engagement;
  });
}

export async function declinePracticeQuote(id: string) {
  return db.transaction(async (tx) => {
    await loadOpen(id, tx, OPEN_STATUSES);
    const [row] = await tx
      .update(practiceQuoteRequests)
      .set({ status: "declined", decidedAt: new Date(), updatedAt: new Date() })
      .where(eq(practiceQuoteRequests.id, id))
      .returning();
    return row;
  });
}

export async function openQuoteCountForOwner(ownerId: string): Promise<number> {
  const rows = await db
    .select({ id: practiceQuoteRequests.id })
    .from(practiceQuoteRequests)
    .where(
      and(
        eq(practiceQuoteRequests.salesOwnerUserId, ownerId),
        inArray(practiceQuoteRequests.status, [...OPEN_STATUSES])
      )
    );
  return rows.length;
}
