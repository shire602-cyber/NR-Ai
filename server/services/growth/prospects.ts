// C1 prospect pipeline: touch ingestion with dedupe, merge, review queue, stage history and the
// stages derived from the C2 activation ledger.
//
// Rules this module keeps:
//  - Identity is a legal entity. Emails live on contacts and are never used to match prospects.
//  - Every arrival is a touch, unique per (source, external_id): a replay is a no-op.
//  - The first-arriving touch fixes `original_source` (DB trigger: immutable); later touches are
//    assists. Merging keeps the earlier prospect as survivor, so the original source survives.
//  - Only exact strong-key matches auto-merge. Name-only, fuzzy and key-contradicting matches are
//    queued for a reviewer. Nothing is merged silently.
//  - payment_cleared / activated are derived from growth_entity_events / growth_entity_activations
//    for the linked company. Nothing here grants any company access.

import { and, asc, desc, eq, inArray, isNull, sql } from "drizzle-orm";
import { db, rowsFromResult } from "../../db";
import {
  companies,
  growthProspectContacts,
  growthProspectReviews,
  growthProspectStageHistory,
  growthProspects,
  growthProspectTouches,
  users,
  type GrowthProspect,
} from "../../../shared/schema";
import { parseEnquiryReference } from "../../../shared/enquiry-reference";
import { uaeToday } from "../../../shared/uae-date";
import {
  DERIVED_PROSPECT_STAGES,
  MANUAL_PROSPECT_STAGES,
  PROSPECT_SOURCES,
  type ProspectListQuery,
  type ProspectSource,
} from "../../../shared/validators/growth-prospects";
import { DomainError } from "../../errors";
import {
  classifyMatch,
  furtherStage,
  normalizeEmail,
  normalizeJurisdiction,
  normalizeLegalName,
  normalizeLicenceId,
  normalizePhone,
  normalizeTrn,
  orderedPair,
  payloadHash,
  type MatchCandidate,
  type MatchKeys,
  type MatchResult,
  type ReviewCandidate,
} from "./prospect-match";
import {
  addressSuppressed,
  isSuppressed,
  recomputeProspectConsent,
  type Tx,
} from "./prospect-suppression";

export { PROSPECT_SOURCES };

const INGEST_LOCK = "growth_prospect_ingest";

export interface IngestContact {
  fullName?: string | null;
  email?: string | null;
  phone?: string | null;
  role?: string | null;
  language?: "en" | "ar" | null;
  /** true: ticked the marketing consent box. Anything else stores no consent. */
  marketingConsent?: boolean | null;
}

export interface IngestInput {
  source: ProspectSource;
  externalId: string;
  receivedAt?: Date;
  legalName: string;
  jurisdiction?: string | null;
  licenceId?: string | null;
  trn?: string | null;
  language?: "en" | "ar" | null;
  currentSoftware?: string | null;
  sizeBand?: string | null;
  partnerRef?: string | null;
  partnerFirmId?: string | null;
  contact?: IngestContact | null;
  /** Raw arrival payload (hashed and kept on the touch). */
  payload: Record<string, unknown>;
}

export type IngestOutcome =
  | { outcome: "replayed"; prospectId: string; touchId: string }
  | { outcome: "created"; prospectId: string; touchId: string; reviewIds: string[] }
  | {
      outcome: "merged";
      prospectId: string;
      touchId: string;
      matchedOn: "licence" | "trn" | "name_jurisdiction";
      reviewIds: string[];
    };

interface NormalizedKeys extends MatchKeys {
  legalName: string;
}

function keysFor(input: IngestInput): NormalizedKeys {
  const legalName = input.legalName.trim();
  const legalNameNormalized = normalizeLegalName(legalName);
  if (!legalNameNormalized) {
    throw new DomainError("GROWTH_NAME_REQUIRED", 400, undefined, "Company name is required");
  }
  const trn = normalizeTrn(input.trn);
  if (trn === "invalid") {
    throw new DomainError("GROWTH_TRN_INVALID", 400, undefined, "TRN must be 15 digits");
  }
  return {
    legalName,
    legalNameNormalized,
    jurisdictionNormalized: normalizeJurisdiction(input.jurisdiction),
    licenceIdNormalized: normalizeLicenceId(input.licenceId),
    trn,
  };
}

// ─── Candidate loading and matching ───────────────────────────────────────────

interface CandidateRow {
  id: string;
  legal_name_normalized: string;
  jurisdiction_normalized: string | null;
  licence_id_normalized: string | null;
  trn: string | null;
}

/** Live prospects that could match: same name, same strong key, or sharing a name token. */
export async function loadCandidates(tx: Tx, keys: MatchKeys): Promise<MatchCandidate[]> {
  const tokens = [
    ...new Set(keys.legalNameNormalized.split(/\s+/).filter((t) => t.length >= 3)),
  ].slice(0, 6);
  const tokenSql = tokens.map((t) => sql`legal_name_normalized LIKE ${"%" + t + "%"}`);
  const orParts = [
    sql`legal_name_normalized = ${keys.legalNameNormalized}`,
    ...(keys.licenceIdNormalized ? [sql`licence_id_normalized = ${keys.licenceIdNormalized}`] : []),
    ...(keys.trn ? [sql`trn = ${keys.trn}`] : []),
    ...tokenSql,
  ];
  const result = await tx.execute(sql`
    SELECT id, legal_name_normalized, jurisdiction_normalized, licence_id_normalized, trn
    FROM growth_prospects
    WHERE merged_into_id IS NULL AND (${sql.join(orParts, sql` OR `)})
    ORDER BY created_at ASC, id ASC
    LIMIT 400`);
  return rowsFromResult<CandidateRow & Record<string, unknown>>(result).map((r) => ({
    id: r.id,
    legalNameNormalized: r.legal_name_normalized,
    jurisdictionNormalized: r.jurisdiction_normalized,
    licenceIdNormalized: r.licence_id_normalized,
    trn: r.trn,
  }));
}

export type MatchPlan = MatchResult & { candidates: MatchCandidate[] };

/** Read-only match plan (shared by ingest and the CSV preview). `overlay` = rows planned earlier. */
export async function planMatch(
  tx: Tx,
  keys: MatchKeys,
  overlay: MatchCandidate[] = []
): Promise<MatchPlan> {
  const candidates = [...(await loadCandidates(tx, keys)), ...overlay];
  return { ...classifyMatch(keys, candidates), candidates };
}

// ─── Ingest ───────────────────────────────────────────────────────────────────

async function resolveLive(tx: Tx, prospectId: string): Promise<string> {
  let id = prospectId;
  for (let i = 0; i < 20; i++) {
    const [row] = await tx
      .select({ mergedIntoId: growthProspects.mergedIntoId })
      .from(growthProspects)
      .where(eq(growthProspects.id, id))
      .limit(1);
    if (!row?.mergedIntoId) return id;
    id = row.mergedIntoId;
  }
  return id;
}

async function lockIngest(tx: Tx): Promise<void> {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext(${INGEST_LOCK}))`);
}

/** True when another live prospect already owns the (jurisdiction, licence) pair or the TRN. */
async function keyTaken(
  tx: Tx,
  excludeId: string | null,
  jurisdictionNormalized: string | null,
  licenceIdNormalized: string | null,
  trn: string | null
): Promise<{ licence: boolean; trn: boolean }> {
  const result = await tx.execute(sql`
    SELECT
      BOOL_OR(${
        jurisdictionNormalized && licenceIdNormalized
          ? sql`(jurisdiction_normalized = ${jurisdictionNormalized} AND licence_id_normalized = ${licenceIdNormalized})`
          : sql`FALSE`
      }) AS licence,
      BOOL_OR(${trn ? sql`trn = ${trn}` : sql`FALSE`}) AS trn
    FROM growth_prospects
    WHERE merged_into_id IS NULL ${excludeId ? sql`AND id <> ${excludeId}::uuid` : sql``}`);
  const row = rowsFromResult<{ licence: boolean | null; trn: boolean | null }>(result)[0];
  return { licence: !!row?.licence, trn: !!row?.trn };
}

async function upsertContact(
  tx: Tx,
  prospectId: string,
  contact: IngestContact | null | undefined,
  source: string,
  now: Date
): Promise<string | null> {
  if (!contact) return null;
  const email = contact.email?.trim() || null;
  const phone = contact.phone?.trim() || null;
  const fullName = contact.fullName?.trim() || null;
  if (!email && !phone && !fullName) return null;
  const emailN = normalizeEmail(email);
  const phoneN = normalizePhone(phone);

  const existing = await tx
    .select()
    .from(growthProspectContacts)
    .where(eq(growthProspectContacts.prospectId, prospectId));
  const match =
    (emailN && existing.find((c) => c.emailNormalized === emailN)) ||
    (!emailN &&
      phoneN &&
      existing.find((c) => !c.emailNormalized && c.phoneNormalized === phoneN)) ||
    (!emailN &&
      !phoneN &&
      fullName &&
      existing.find((c) => !c.emailNormalized && !c.phoneNormalized && c.fullName === fullName)) ||
    null;

  if (match) {
    const patch: Partial<typeof growthProspectContacts.$inferInsert> = {};
    if (!match.fullName && fullName) patch.fullName = fullName;
    if (!match.phone && phone) {
      patch.phone = phone;
      patch.phoneNormalized = phoneN;
    }
    if (!match.role && contact.role) patch.role = contact.role;
    if (!match.language && contact.language) patch.language = contact.language;
    if (
      contact.marketingConsent === true &&
      !match.suppressedAt &&
      match.consentState !== "opted_in"
    ) {
      patch.consentState = "opted_in";
      patch.consentAt = now;
      patch.consentSource = source;
    }
    if (Object.keys(patch).length > 0) {
      await tx
        .update(growthProspectContacts)
        .set(patch)
        .where(eq(growthProspectContacts.id, match.id));
    }
    return match.id;
  }

  const [prospect] = await tx
    .select({ suppressedAt: growthProspects.suppressedAt })
    .from(growthProspects)
    .where(eq(growthProspects.id, prospectId))
    .limit(1);
  // A person who opted out before stays opted out when they arrive again by any channel.
  const suppressed = !!prospect?.suppressedAt || (await addressSuppressed(emailN, phoneN, tx));
  const consented = contact.marketingConsent === true && !suppressed;
  const [row] = await tx
    .insert(growthProspectContacts)
    .values({
      prospectId,
      fullName,
      email,
      emailNormalized: emailN,
      phone,
      phoneNormalized: phoneN,
      role: contact.role ?? null,
      language: contact.language ?? null,
      consentState: suppressed ? "opted_out" : consented ? "opted_in" : "none",
      consentAt: consented ? now : null,
      consentSource: consented ? source : null,
      suppressedAt: suppressed ? now : null,
    })
    .returning({ id: growthProspectContacts.id });
  return row.id;
}

async function queueReviews(
  tx: Tx,
  prospectId: string,
  candidates: ReviewCandidate[]
): Promise<string[]> {
  const ids: string[] = [];
  for (const c of candidates) {
    if (c.id === prospectId || c.id.startsWith("virtual:")) continue;
    const [a, b] = orderedPair(prospectId, c.id);
    const [row] = await tx
      .insert(growthProspectReviews)
      .values({
        prospectId: a,
        candidateProspectId: b,
        matchKind: c.kind,
        score: c.score,
      })
      .onConflictDoNothing()
      .returning({ id: growthProspectReviews.id });
    if (row) ids.push(row.id);
  }
  return ids;
}

/** Fill blank prospect fields from a later arrival (never overwrite, never move a strong key). */
async function fillBlanks(
  tx: Tx,
  prospect: GrowthProspect,
  input: IngestInput,
  keys: NormalizedKeys
) {
  const patch: Partial<typeof growthProspects.$inferInsert> = {};
  if (!prospect.currentSoftware && input.currentSoftware)
    patch.currentSoftware = input.currentSoftware;
  if (!prospect.sizeBand && input.sizeBand) patch.sizeBand = input.sizeBand;
  if (!prospect.partnerRef && input.partnerRef) patch.partnerRef = input.partnerRef;
  if (!prospect.partnerFirmId && input.partnerFirmId) patch.partnerFirmId = input.partnerFirmId;

  const wantJurisdiction = !prospect.jurisdictionNormalized && keys.jurisdictionNormalized;
  const wantLicence = !prospect.licenceIdNormalized && keys.licenceIdNormalized;
  const wantTrn = !prospect.trn && keys.trn;
  if (wantJurisdiction || wantLicence || wantTrn) {
    const jur = prospect.jurisdictionNormalized ?? keys.jurisdictionNormalized;
    const lic = prospect.licenceIdNormalized ?? keys.licenceIdNormalized;
    const taken = await keyTaken(tx, prospect.id, jur, lic, wantTrn ? keys.trn : null);
    if (!taken.licence) {
      if (wantJurisdiction) {
        patch.jurisdiction = input.jurisdiction?.trim() ?? null;
        patch.jurisdictionNormalized = keys.jurisdictionNormalized;
      }
      if (wantLicence) {
        patch.licenceId = input.licenceId?.trim() ?? null;
        patch.licenceIdNormalized = keys.licenceIdNormalized;
      }
    }
    if (wantTrn && !taken.trn) patch.trn = keys.trn;
  }
  if (Object.keys(patch).length > 0) {
    await tx
      .update(growthProspects)
      .set({ ...patch, updatedAt: new Date() })
      .where(eq(growthProspects.id, prospect.id));
  }
}

export async function ingestTouch(input: IngestInput): Promise<IngestOutcome> {
  return db.transaction(async (tx) => {
    await lockIngest(tx);
    return ingestInTx(tx, input);
  });
}

export async function ingestInTx(tx: Tx, input: IngestInput): Promise<IngestOutcome> {
  if (!PROSPECT_SOURCES.includes(input.source)) {
    throw new DomainError("GROWTH_SOURCE_INVALID", 400, undefined, "Unknown channel");
  }
  const externalId = input.externalId.trim();
  if (!externalId) {
    throw new DomainError("GROWTH_EXTERNAL_ID_REQUIRED", 400, undefined, "External id is required");
  }
  const keys = keysFor(input);

  const [prior] = await tx
    .select({ id: growthProspectTouches.id, prospectId: growthProspectTouches.prospectId })
    .from(growthProspectTouches)
    .where(
      and(
        eq(growthProspectTouches.source, input.source),
        eq(growthProspectTouches.externalId, externalId)
      )
    )
    .limit(1);
  if (prior) {
    return {
      outcome: "replayed",
      touchId: prior.id,
      prospectId: await resolveLive(tx, prior.prospectId),
    };
  }

  const now = new Date();
  const receivedAt = input.receivedAt ?? now;
  const hash = payloadHash(input.payload);
  const plan = await planMatch(tx, keys);
  const [strongFirst] = plan.strong;

  if (strongFirst) {
    const [target] = await tx
      .select()
      .from(growthProspects)
      .where(eq(growthProspects.id, strongFirst.id))
      .limit(1);
    const contactId = await upsertContact(tx, target.id, input.contact, input.source, now);
    const [touch] = await tx
      .insert(growthProspectTouches)
      .values({
        prospectId: target.id,
        ingestedProspectId: target.id,
        contactId,
        source: input.source,
        externalId,
        receivedAt,
        payloadHash: hash,
        payload: input.payload,
        isPrimary: false,
      })
      .onConflictDoNothing()
      .returning({ id: growthProspectTouches.id });
    if (!touch) {
      // Lost a race with an identical arrival: report it as the replay it is.
      const [again] = await tx
        .select({ id: growthProspectTouches.id, prospectId: growthProspectTouches.prospectId })
        .from(growthProspectTouches)
        .where(
          and(
            eq(growthProspectTouches.source, input.source),
            eq(growthProspectTouches.externalId, externalId)
          )
        )
        .limit(1);
      return { outcome: "replayed", touchId: again.id, prospectId: again.prospectId };
    }
    await fillBlanks(tx, target, input, keys);
    await recomputeProspectConsent(tx, target.id);
    // Several prospects share these strong keys: attach to the earliest, let a reviewer decide.
    const conflicts: ReviewCandidate[] = plan.strong
      .slice(1)
      .map((s) => ({ id: s.id, kind: "strong_key_conflict", score: 95 }));
    const reviewIds = await queueReviews(tx, target.id, [...conflicts, ...plan.review]);
    return {
      outcome: "merged",
      prospectId: target.id,
      touchId: touch.id,
      matchedOn: strongFirst.key,
      reviewIds,
    };
  }

  // No strong match: a new prospect. A strong key already owned by another prospect (a reviewable
  // contradiction) is not stored here, so the unique indexes keep one live owner per key.
  const taken = await keyTaken(
    tx,
    null,
    keys.jurisdictionNormalized,
    keys.licenceIdNormalized,
    keys.trn
  );
  const storeLicence = !!keys.licenceIdNormalized && !taken.licence;
  const [prospect] = await tx
    .insert(growthProspects)
    .values({
      legalName: keys.legalName,
      legalNameNormalized: keys.legalNameNormalized,
      jurisdiction: input.jurisdiction?.trim() || null,
      jurisdictionNormalized: keys.jurisdictionNormalized,
      licenceId: storeLicence ? (input.licenceId?.trim() ?? null) : null,
      licenceIdNormalized: storeLicence ? keys.licenceIdNormalized : null,
      trn: keys.trn && !taken.trn ? keys.trn : null,
      language: input.language ?? "en",
      currentSoftware: input.currentSoftware?.trim() || null,
      sizeBand: input.sizeBand?.trim() || null,
      originalSource: input.source,
      partnerRef: input.partnerRef?.trim() || null,
      partnerFirmId: input.partnerFirmId ?? null,
      stage: "new",
    })
    .returning();
  const contactId = await upsertContact(tx, prospect.id, input.contact, input.source, now);
  const [touch] = await tx
    .insert(growthProspectTouches)
    .values({
      prospectId: prospect.id,
      ingestedProspectId: prospect.id,
      contactId,
      source: input.source,
      externalId,
      receivedAt,
      payloadHash: hash,
      payload: input.payload,
      isPrimary: true,
    })
    .returning({ id: growthProspectTouches.id });
  await tx.insert(growthProspectStageHistory).values({
    prospectId: prospect.id,
    fromStage: null,
    toStage: "new",
    reason: `arrived via ${input.source}`,
    derived: false,
    actorUserId: null,
  });
  await recomputeProspectConsent(tx, prospect.id);
  const reviewIds = await queueReviews(tx, prospect.id, plan.review);
  return { outcome: "created", prospectId: prospect.id, touchId: touch.id, reviewIds };
}

// ─── Merge and review ─────────────────────────────────────────────────────────

/** Merge two live prospects. The earlier one survives, so its original source is preserved. */
export async function mergeInTx(
  tx: Tx,
  aId: string,
  bId: string,
  actor: string | null,
  reason: string
): Promise<{ survivorId: string; mergedId: string }> {
  if (aId === bId) {
    throw new DomainError(
      "GROWTH_MERGE_SELF",
      400,
      undefined,
      "Cannot merge a prospect with itself"
    );
  }
  const rows = await tx
    .select()
    .from(growthProspects)
    .where(inArray(growthProspects.id, [aId, bId]));
  if (rows.length !== 2) {
    throw new DomainError("GROWTH_PROSPECT_NOT_FOUND", 404, undefined, "Prospect not found");
  }
  if (rows.some((r) => r.mergedIntoId)) {
    throw new DomainError("GROWTH_PROSPECT_MERGED", 409, undefined, "Prospect was already merged");
  }
  const [survivor, loser] = [...rows].sort(
    (x, y) => x.createdAt.getTime() - y.createdAt.getTime() || (x.id < y.id ? -1 : 1)
  );
  if (
    survivor.linkedCompanyId &&
    loser.linkedCompanyId &&
    survivor.linkedCompanyId !== loser.linkedCompanyId
  ) {
    throw new DomainError(
      "GROWTH_MERGE_COMPANY_CONFLICT",
      409,
      undefined,
      "Both prospects are linked to different companies"
    );
  }
  const now = new Date();

  // Retire the loser first so the live-key unique indexes free up for the survivor.
  await tx
    .update(growthProspects)
    .set({ mergedIntoId: survivor.id, updatedAt: now })
    .where(eq(growthProspects.id, loser.id));

  await tx
    .update(growthProspectTouches)
    .set({ prospectId: survivor.id, isPrimary: false })
    .where(
      and(eq(growthProspectTouches.prospectId, loser.id), eq(growthProspectTouches.isPrimary, true))
    );
  await tx
    .update(growthProspectTouches)
    .set({ prospectId: survivor.id })
    .where(eq(growthProspectTouches.prospectId, loser.id));

  // Contacts: one per email on the survivor; duplicates repoint their touches and merge consent.
  const survivorContacts = await tx
    .select()
    .from(growthProspectContacts)
    .where(eq(growthProspectContacts.prospectId, survivor.id));
  const loserContacts = await tx
    .select()
    .from(growthProspectContacts)
    .where(eq(growthProspectContacts.prospectId, loser.id));
  for (const c of loserContacts) {
    const twin = c.emailNormalized
      ? survivorContacts.find((s) => s.emailNormalized === c.emailNormalized)
      : undefined;
    if (!twin) {
      await tx
        .update(growthProspectContacts)
        .set({ prospectId: survivor.id })
        .where(eq(growthProspectContacts.id, c.id));
      survivorContacts.push({ ...c, prospectId: survivor.id });
      continue;
    }
    await tx
      .update(growthProspectTouches)
      .set({ contactId: twin.id })
      .where(eq(growthProspectTouches.contactId, c.id));
    const patch: Partial<typeof growthProspectContacts.$inferInsert> = {};
    if (c.suppressedAt && !twin.suppressedAt) {
      patch.suppressedAt = c.suppressedAt;
      patch.consentState = "opted_out";
    } else if (
      !twin.suppressedAt &&
      twin.consentState !== "opted_in" &&
      c.consentState === "opted_in"
    ) {
      patch.consentState = "opted_in";
      patch.consentAt = c.consentAt;
      patch.consentSource = c.consentSource;
    }
    if (!twin.fullName && c.fullName) patch.fullName = c.fullName;
    if (!twin.phone && c.phone) {
      patch.phone = c.phone;
      patch.phoneNormalized = c.phoneNormalized;
    }
    if (Object.keys(patch).length > 0) {
      await tx
        .update(growthProspectContacts)
        .set(patch)
        .where(eq(growthProspectContacts.id, twin.id));
    }
    // The duplicate stays on the retired prospect as history.
  }

  const stage = furtherStage(survivor.stage, loser.stage);
  const patch: Partial<typeof growthProspects.$inferInsert> = { updatedAt: now };
  if (stage !== survivor.stage) {
    patch.stage = stage;
    if (stage !== "lost") patch.lossReason = null;
  }
  if (!survivor.ownerUserId && loser.ownerUserId) patch.ownerUserId = loser.ownerUserId;
  if (!survivor.nextAction && loser.nextAction) {
    patch.nextAction = loser.nextAction;
    patch.nextActionDue = loser.nextActionDue;
  }
  if (!survivor.currentSoftware && loser.currentSoftware)
    patch.currentSoftware = loser.currentSoftware;
  if (!survivor.sizeBand && loser.sizeBand) patch.sizeBand = loser.sizeBand;
  if (!survivor.partnerRef && loser.partnerRef) patch.partnerRef = loser.partnerRef;
  if (!survivor.partnerFirmId && loser.partnerFirmId) patch.partnerFirmId = loser.partnerFirmId;
  if (!survivor.linkedCompanyId && loser.linkedCompanyId) {
    patch.linkedCompanyId = loser.linkedCompanyId;
  }
  if (loser.suppressedAt && !survivor.suppressedAt) patch.suppressedAt = loser.suppressedAt;
  const nextJur = survivor.jurisdictionNormalized ?? loser.jurisdictionNormalized;
  const nextLic = survivor.licenceIdNormalized ?? loser.licenceIdNormalized;
  const nextTrn = survivor.trn ?? loser.trn;
  const taken = await keyTaken(tx, survivor.id, nextJur, nextLic, survivor.trn ? null : nextTrn);
  if (!survivor.jurisdictionNormalized && loser.jurisdictionNormalized && !taken.licence) {
    patch.jurisdiction = loser.jurisdiction;
    patch.jurisdictionNormalized = loser.jurisdictionNormalized;
  }
  if (!survivor.licenceIdNormalized && loser.licenceIdNormalized && !taken.licence) {
    patch.licenceId = loser.licenceId;
    patch.licenceIdNormalized = loser.licenceIdNormalized;
  }
  if (!survivor.trn && loser.trn && !taken.trn) patch.trn = loser.trn;
  await tx.update(growthProspects).set(patch).where(eq(growthProspects.id, survivor.id));
  if (stage !== survivor.stage) {
    await tx.insert(growthProspectStageHistory).values({
      prospectId: survivor.id,
      fromStage: survivor.stage,
      toStage: stage,
      reason: `merge: ${reason}`,
      derived: false,
      actorUserId: actor,
    });
  }
  await recomputeProspectConsent(tx, survivor.id);

  // Other open review items that pointed at the loser now point at the survivor (or are moot).
  const open = await tx
    .select()
    .from(growthProspectReviews)
    .where(
      and(
        eq(growthProspectReviews.status, "open"),
        sql`(${growthProspectReviews.prospectId} = ${loser.id} OR ${growthProspectReviews.candidateProspectId} = ${loser.id})`
      )
    );
  for (const r of open) {
    const other = r.prospectId === loser.id ? r.candidateProspectId : r.prospectId;
    if (other === survivor.id) {
      await tx
        .update(growthProspectReviews)
        .set({ status: "merged", resolvedBy: actor, resolvedAt: now, note: reason })
        .where(eq(growthProspectReviews.id, r.id));
      continue;
    }
    const [a, b] = orderedPair(survivor.id, other);
    const clash = await tx
      .select({ id: growthProspectReviews.id })
      .from(growthProspectReviews)
      .where(
        and(
          eq(growthProspectReviews.prospectId, a),
          eq(growthProspectReviews.candidateProspectId, b)
        )
      )
      .limit(1);
    if (clash.length > 0) {
      await tx
        .update(growthProspectReviews)
        .set({ status: "superseded", resolvedBy: actor, resolvedAt: now, note: "merged elsewhere" })
        .where(eq(growthProspectReviews.id, r.id));
    } else {
      await tx
        .update(growthProspectReviews)
        .set({ prospectId: a, candidateProspectId: b })
        .where(eq(growthProspectReviews.id, r.id));
    }
  }
  return { survivorId: survivor.id, mergedId: loser.id };
}

export interface ReviewResolution {
  reviewId: string;
  decision: "merge" | "keep_separate";
  survivorId?: string;
  mergedId?: string;
}

export async function resolveReview(
  reviewId: string,
  decision: "merge" | "keep_separate",
  note: string | null,
  actor: string
): Promise<ReviewResolution> {
  return db.transaction(async (tx) => {
    await lockIngest(tx);
    const [review] = await tx
      .select()
      .from(growthProspectReviews)
      .where(eq(growthProspectReviews.id, reviewId))
      .limit(1);
    if (!review) {
      throw new DomainError("GROWTH_REVIEW_NOT_FOUND", 404, undefined, "Review item not found");
    }
    if (review.status !== "open") {
      throw new DomainError(
        "GROWTH_REVIEW_RESOLVED",
        409,
        undefined,
        "Review item already resolved"
      );
    }
    const now = new Date();
    if (decision === "keep_separate") {
      await tx
        .update(growthProspectReviews)
        .set({ status: "kept_separate", note, resolvedBy: actor, resolvedAt: now })
        .where(eq(growthProspectReviews.id, reviewId));
      return { reviewId, decision };
    }
    const { survivorId, mergedId } = await mergeInTx(
      tx,
      review.prospectId,
      review.candidateProspectId,
      actor,
      note ?? `reviewer merge (${review.matchKind})`
    );
    await tx
      .update(growthProspectReviews)
      .set({ status: "merged", note, resolvedBy: actor, resolvedAt: now })
      .where(eq(growthProspectReviews.id, reviewId));
    await syncDerivedStageInTx(tx, survivorId);
    return { reviewId, decision, survivorId, mergedId };
  });
}

export async function listReviews(status: "open" | "all" = "open") {
  const rows = await db
    .select()
    .from(growthProspectReviews)
    .where(status === "open" ? eq(growthProspectReviews.status, "open") : undefined)
    .orderBy(desc(growthProspectReviews.score), asc(growthProspectReviews.createdAt))
    .limit(500);
  const ids = [...new Set(rows.flatMap((r) => [r.prospectId, r.candidateProspectId]))];
  const prospects = ids.length
    ? await db.select().from(growthProspects).where(inArray(growthProspects.id, ids))
    : [];
  const byId = new Map(prospects.map((p) => [p.id, p]));
  const brief = (id: string) => {
    const p = byId.get(id);
    return p
      ? {
          id: p.id,
          legalName: p.legalName,
          jurisdiction: p.jurisdiction,
          licenceId: p.licenceId,
          trn: p.trn,
          originalSource: p.originalSource,
          stage: p.stage,
          createdAt: p.createdAt,
        }
      : null;
  };
  return rows.map((r) => ({
    ...r,
    prospect: brief(r.prospectId),
    candidate: brief(r.candidateProspectId),
  }));
}

// ─── Stage, ownership, company link ───────────────────────────────────────────

async function requireLiveProspect(tx: Tx, id: string): Promise<GrowthProspect> {
  const [p] = await tx.select().from(growthProspects).where(eq(growthProspects.id, id)).limit(1);
  if (!p) throw new DomainError("GROWTH_PROSPECT_NOT_FOUND", 404, undefined, "Prospect not found");
  if (p.mergedIntoId) {
    throw new DomainError(
      "GROWTH_PROSPECT_MERGED",
      409,
      { mergedIntoId: p.mergedIntoId },
      "Prospect was merged into another"
    );
  }
  return p;
}

export async function transitionStage(
  prospectId: string,
  input: {
    stage: (typeof MANUAL_PROSPECT_STAGES)[number];
    lossReason?: string | null;
    note?: string | null;
  },
  actor: string
): Promise<{ changed: boolean; from: string; to: string }> {
  if ((DERIVED_PROSPECT_STAGES as readonly string[]).includes(input.stage)) {
    throw new DomainError(
      "GROWTH_STAGE_DERIVED",
      422,
      undefined,
      "This stage comes from the ledger"
    );
  }
  return db.transaction(async (tx) => {
    const p = await requireLiveProspect(tx, prospectId);
    if ((DERIVED_PROSPECT_STAGES as readonly string[]).includes(p.stage)) {
      throw new DomainError(
        "GROWTH_STAGE_LOCKED_BY_LEDGER",
        409,
        undefined,
        "Stage is set by the activation ledger"
      );
    }
    const lossReason = input.lossReason?.trim() || null;
    if (input.stage === "lost" && !lossReason) {
      throw new DomainError(
        "GROWTH_LOSS_REASON_REQUIRED",
        422,
        undefined,
        "Loss reason is required"
      );
    }
    if (p.stage === input.stage && !(input.stage === "lost" && lossReason !== p.lossReason)) {
      return { changed: false, from: p.stage, to: p.stage };
    }
    await tx
      .update(growthProspects)
      .set({
        stage: input.stage,
        lossReason: input.stage === "lost" ? lossReason : null,
        updatedAt: new Date(),
      })
      .where(eq(growthProspects.id, prospectId));
    await tx.insert(growthProspectStageHistory).values({
      prospectId,
      fromStage: p.stage,
      toStage: input.stage,
      reason: input.stage === "lost" ? lossReason : input.note?.trim() || null,
      derived: false,
      actorUserId: actor,
    });
    return { changed: true, from: p.stage, to: input.stage };
  });
}

export async function assignProspect(
  prospectId: string,
  input: {
    ownerUserId?: string | null;
    nextAction?: string | null;
    nextActionDue?: string | null;
  }
): Promise<GrowthProspect> {
  return db.transaction(async (tx) => {
    await requireLiveProspect(tx, prospectId);
    const patch: Partial<typeof growthProspects.$inferInsert> = { updatedAt: new Date() };
    if (input.ownerUserId !== undefined) {
      if (input.ownerUserId) {
        const [u] = await tx
          .select({ id: users.id, isAdmin: users.isAdmin })
          .from(users)
          .where(eq(users.id, input.ownerUserId))
          .limit(1);
        if (!u?.isAdmin) {
          throw new DomainError("GROWTH_OWNER_INVALID", 422, undefined, "Owner must be NR staff");
        }
      }
      patch.ownerUserId = input.ownerUserId;
    }
    if (input.nextAction !== undefined) patch.nextAction = input.nextAction?.trim() || null;
    if (input.nextActionDue !== undefined) patch.nextActionDue = input.nextActionDue;
    const [row] = await tx
      .update(growthProspects)
      .set(patch)
      .where(eq(growthProspects.id, prospectId))
      .returning();
    return row;
  });
}

/** Link a prospect to its customer company. Records the link only: no company access follows. */
export async function linkCompany(prospectId: string, companyId: string): Promise<GrowthProspect> {
  return db.transaction(async (tx) => {
    await lockIngest(tx);
    await requireLiveProspect(tx, prospectId);
    const [company] = await tx
      .select({ id: companies.id })
      .from(companies)
      .where(eq(companies.id, companyId))
      .limit(1);
    if (!company) throw new DomainError("COMPANY_NOT_FOUND", 404, undefined, "Company not found");
    const other = await tx
      .select({ id: growthProspects.id })
      .from(growthProspects)
      .where(
        and(
          eq(growthProspects.linkedCompanyId, companyId),
          isNull(growthProspects.mergedIntoId),
          sql`${growthProspects.id} <> ${prospectId}`
        )
      )
      .limit(1);
    if (other.length > 0) {
      throw new DomainError(
        "GROWTH_COMPANY_ALREADY_LINKED",
        409,
        { prospectId: other[0].id },
        "Company is linked to another prospect"
      );
    }
    await tx
      .update(growthProspects)
      .set({ linkedCompanyId: companyId, updatedAt: new Date() })
      .where(eq(growthProspects.id, prospectId));
    await syncDerivedStageInTx(tx, prospectId);
    const [row] = await tx.select().from(growthProspects).where(eq(growthProspects.id, prospectId));
    return row;
  });
}

// ─── Derived stages from the C2 ledger ────────────────────────────────────────

/**
 * payment_cleared / activated for a linked company, read from the C2 ledger
 * (growth_entity_events / growth_entity_activations). Non-production companies never count.
 */
export async function ledgerStageForCompany(
  tx: Tx,
  companyId: string
): Promise<"payment_cleared" | "activated" | null> {
  const result = await tx.execute(sql`
    SELECT
      (SELECT classification FROM growth_company_classifications WHERE company_id = ${companyId}::uuid) AS classification,
      EXISTS (SELECT 1 FROM growth_entity_events
              WHERE company_id = ${companyId}::uuid AND event_type = 'payment_cleared') AS paid,
      (SELECT status FROM growth_entity_activations WHERE company_id = ${companyId}::uuid) AS activation_status`);
  const row = rowsFromResult<{
    classification: string | null;
    paid: boolean;
    activation_status: string | null;
  }>(result)[0];
  if (!row) return null;
  if (row.classification && row.classification !== "production") return null;
  if (row.activation_status === "active") return "activated";
  if (row.paid) return "payment_cleared";
  return null;
}

export async function syncDerivedStageInTx(tx: Tx, prospectId: string): Promise<boolean> {
  const [p] = await tx.select().from(growthProspects).where(eq(growthProspects.id, prospectId));
  if (!p || p.mergedIntoId || !p.linkedCompanyId) return false;
  const derived = await ledgerStageForCompany(tx, p.linkedCompanyId);
  const current = p.stage;
  const isDerivedNow = (DERIVED_PROSPECT_STAGES as readonly string[]).includes(current);
  // Evidence vanished (a correction): fall back to the last hand-set stage, `accepted`.
  const target = derived ?? (isDerivedNow ? "accepted" : null);
  if (!target || target === current) return false;
  await tx
    .update(growthProspects)
    .set({ stage: target, lossReason: null, updatedAt: new Date() })
    .where(eq(growthProspects.id, prospectId));
  await tx.insert(growthProspectStageHistory).values({
    prospectId,
    fromStage: current,
    toStage: target,
    reason: "c2_ledger",
    derived: true,
    actorUserId: null,
  });
  return true;
}

/** Re-derive the stage of every live prospect that is linked to a company. */
export async function refreshDerivedStages(): Promise<number> {
  const linked = await db
    .select({ id: growthProspects.id })
    .from(growthProspects)
    .where(
      and(isNull(growthProspects.mergedIntoId), sql`${growthProspects.linkedCompanyId} IS NOT NULL`)
    );
  let changed = 0;
  for (const { id } of linked) {
    const did = await db.transaction((tx) => syncDerivedStageInTx(tx, id));
    if (did) changed++;
  }
  return changed;
}

// ─── Reads ────────────────────────────────────────────────────────────────────

export async function listProspects(q: ProspectListQuery) {
  await refreshDerivedStages();
  const conds = [sql`p.merged_into_id IS NULL`];
  if (q.owner === "unassigned") conds.push(sql`p.owner_user_id IS NULL`);
  else if (q.owner) conds.push(sql`p.owner_user_id = ${q.owner}::uuid`);
  if (q.stage) conds.push(sql`p.stage = ${q.stage}`);
  if (q.source) conds.push(sql`p.original_source = ${q.source}`);
  if (q.due === "today") {
    conds.push(sql`p.next_action_due IS NOT NULL AND p.next_action_due <= ${uaeToday()}`);
    conds.push(sql`p.stage NOT IN ('lost', 'activated')`);
  }
  if (q.q) {
    const needle = normalizeLegalName(q.q);
    // ENQ reference (touch id prefix) and contact email are matched here but never returned.
    const enqPrefix = parseEnquiryReference(q.q);
    const emailN = normalizeEmail(q.q);
    conds.push(
      sql`(p.legal_name_normalized LIKE ${"%" + needle.replace(/[%_\\]/g, "") + "%"} OR p.legal_name ILIKE ${"%" + q.q.replace(/[%_\\]/g, "") + "%"} OR EXISTS (SELECT 1 FROM growth_prospect_touches t WHERE t.prospect_id = p.id AND t.source = 'inbound_form' AND ${enqPrefix}::text IS NOT NULL AND left(replace(t.id::text, '-', ''), 10) = ${enqPrefix}::text) OR EXISTS (SELECT 1 FROM growth_prospect_contacts c WHERE c.prospect_id = p.id AND ${emailN}::text IS NOT NULL AND c.email_normalized = ${emailN}::text))`
    );
  }
  const where = sql.join(conds, sql` AND `);
  const limit = q.limit ?? 50;
  const offset = q.offset ?? 0;
  const rows = rowsFromResult<Record<string, unknown>>(
    await db.execute(sql`
      SELECT p.id, p.legal_name, p.jurisdiction, p.licence_id, p.trn, p.language, p.original_source,
             p.partner_firm_id, p.partner_ref, p.owner_user_id, p.next_action, p.next_action_due,
             p.stage, p.loss_reason, p.consent_state, p.suppressed_at, p.linked_company_id,
             p.created_at, p.updated_at,
             (SELECT COUNT(*)::int FROM growth_prospect_touches t WHERE t.prospect_id = p.id AND NOT t.is_primary) AS assist_count,
             (SELECT COUNT(*)::int FROM growth_prospect_contacts c WHERE c.prospect_id = p.id) AS contact_count,
             (SELECT COUNT(*)::int FROM growth_prospect_reviews r
                WHERE r.status = 'open' AND (r.prospect_id = p.id OR r.candidate_prospect_id = p.id)) AS open_reviews
      FROM growth_prospects p
      WHERE ${where}
      ORDER BY p.next_action_due ASC NULLS LAST, p.created_at DESC, p.id
      LIMIT ${limit} OFFSET ${offset}`)
  );
  const total = rowsFromResult<{ n: number }>(
    await db.execute(sql`SELECT COUNT(*)::int AS n FROM growth_prospects p WHERE ${where}`)
  )[0]?.n;
  return {
    total: total ?? 0,
    limit,
    offset,
    prospects: rows.map((r) => ({
      id: r.id,
      legalName: r.legal_name,
      jurisdiction: r.jurisdiction,
      licenceId: r.licence_id,
      trn: r.trn,
      language: r.language,
      originalSource: r.original_source,
      partnerFirmId: r.partner_firm_id,
      partnerRef: r.partner_ref,
      ownerUserId: r.owner_user_id,
      nextAction: r.next_action,
      nextActionDue: r.next_action_due,
      stage: r.stage,
      lossReason: r.loss_reason,
      consentState: r.consent_state,
      suppressed: !!r.suppressed_at,
      linkedCompanyId: r.linked_company_id,
      assistCount: r.assist_count,
      contactCount: r.contact_count,
      openReviews: r.open_reviews,
      createdAt: r.created_at,
      updatedAt: r.updated_at,
    })),
  };
}

export async function getProspectDetail(id: string) {
  const [first] = await db
    .select()
    .from(growthProspects)
    .where(eq(growthProspects.id, id))
    .limit(1);
  if (!first)
    throw new DomainError("GROWTH_PROSPECT_NOT_FOUND", 404, undefined, "Prospect not found");
  const liveId = first.mergedIntoId ? await db.transaction((tx) => resolveLive(tx, id)) : id;
  await db.transaction((tx) => syncDerivedStageInTx(tx, liveId));
  const [prospect] = await db.select().from(growthProspects).where(eq(growthProspects.id, liveId));
  const mergedFrom = await db
    .select({ id: growthProspects.id, legalName: growthProspects.legalName })
    .from(growthProspects)
    .where(eq(growthProspects.mergedIntoId, liveId));
  const historyIds = [liveId, ...mergedFrom.map((m) => m.id)];
  const [contacts, touches, history, reviews] = await Promise.all([
    db
      .select()
      .from(growthProspectContacts)
      .where(eq(growthProspectContacts.prospectId, liveId))
      .orderBy(asc(growthProspectContacts.createdAt)),
    db
      .select()
      .from(growthProspectTouches)
      .where(eq(growthProspectTouches.prospectId, liveId))
      .orderBy(asc(growthProspectTouches.createdAt)),
    db
      .select()
      .from(growthProspectStageHistory)
      .where(inArray(growthProspectStageHistory.prospectId, historyIds))
      .orderBy(asc(growthProspectStageHistory.occurredAt), asc(growthProspectStageHistory.id)),
    db
      .select()
      .from(growthProspectReviews)
      .where(
        and(
          eq(growthProspectReviews.status, "open"),
          sql`(${growthProspectReviews.prospectId} = ${liveId} OR ${growthProspectReviews.candidateProspectId} = ${liveId})`
        )
      ),
  ]);
  const contactViews = [];
  for (const c of contacts) {
    contactViews.push({
      ...c,
      suppressed: await isSuppressed({ id: c.id, email: c.email, phone: c.phone }),
    });
  }
  return {
    prospect: { ...prospect, suppressed: !!prospect.suppressedAt },
    mergedFrom,
    contacts: contactViews,
    touches: touches.map((t) => ({ ...t, role: t.isPrimary ? "primary" : "assist" })),
    stageHistory: history,
    openReviews: reviews,
  };
}

/** Founder drilldown: prospects by original source and by assist, with stage counts. */
export async function founderDrilldown() {
  await refreshDerivedStages();
  const byOriginal = rowsFromResult<{ source: string; stage: string; n: number }>(
    await db.execute(sql`
      SELECT original_source AS source, stage, COUNT(*)::int AS n
      FROM growth_prospects WHERE merged_into_id IS NULL
      GROUP BY original_source, stage`)
  );
  const byAssist = rowsFromResult<{ source: string; n: number }>(
    await db.execute(sql`
      SELECT t.source, COUNT(DISTINCT t.prospect_id)::int AS n
      FROM growth_prospect_touches t
      JOIN growth_prospects p ON p.id = t.prospect_id AND p.merged_into_id IS NULL
      WHERE NOT t.is_primary
      GROUP BY t.source`)
  );
  const originalMap = new Map<
    string,
    { source: string; prospects: number; byStage: Record<string, number> }
  >();
  for (const r of byOriginal) {
    const entry = originalMap.get(r.source) ?? { source: r.source, prospects: 0, byStage: {} };
    entry.prospects += r.n;
    entry.byStage[r.stage] = (entry.byStage[r.stage] ?? 0) + r.n;
    originalMap.set(r.source, entry);
  }
  const total = [...originalMap.values()].reduce((s, e) => s + e.prospects, 0);
  return {
    total,
    byOriginalSource: PROSPECT_SOURCES.map(
      (s) => originalMap.get(s) ?? { source: s, prospects: 0, byStage: {} }
    ),
    byAssist: PROSPECT_SOURCES.map((s) => ({
      source: s,
      prospects: byAssist.find((r) => r.source === s)?.n ?? 0,
    })),
  };
}
