// C2 admin-recorded payment sources and lifecycle producers.
//
// - Offline NR payment: a confirmed bank transfer / cheque NR received for one company.
// - Practice agreement: a confirmed paid agreement that names the companies it covers. There is no
//   agreement table in the schema (`engagements` is the firm's own service contract with its client,
//   not an NR invoice), so the agreement is identified by an admin-supplied reference and the
//   covered companies are named explicitly. A firm's own payment never activates anything by
//   itself: only the named companies receive a payment event.
// - Refund / loss / correction producers shared by the Stripe handlers and the admin endpoint.

import { eq, inArray } from "drizzle-orm";
import { db } from "../../db";
import {
  companies,
  engagements,
  firmClientLinks,
  growthEntityEvents,
} from "../../../shared/schema";
import { DomainError } from "../../errors";
import { recordGrowthEvent, recordGrowthEventSafe, type RecordResult } from "./activation-ledger";

/** Calendar date (YYYY-MM-DD) at 00:00 Asia/Dubai as an instant. */
export function dubaiDateToInstant(date: string): Date {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (m) {
    const probe = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
    if (probe.toISOString().slice(0, 10) === date) return new Date(`${date}T00:00:00+04:00`);
  }
  throw new DomainError("INVALID_DATE", 422, { date }, "Date must be a valid YYYY-MM-DD");
}

async function requireCompany(companyId: string): Promise<void> {
  const [row] = await db
    .select({ id: companies.id })
    .from(companies)
    .where(eq(companies.id, companyId))
    .limit(1);
  if (!row) throw new DomainError("COMPANY_NOT_FOUND", 404, undefined, "Company not found");
}

async function existingEvent(key: string) {
  const [row] = await db
    .select()
    .from(growthEntityEvents)
    .where(eq(growthEntityEvents.idempotencyKey, key))
    .limit(1);
  return row ?? null;
}

export interface OfflinePaymentInput {
  companyId: string;
  /** Integer fils. */
  amountFils: number;
  reference: string;
  receivedAt: Date;
  actor: string | null;
}

/** Record a confirmed offline NR payment. Replays collapse; a reused reference for another company is a 409. */
export async function recordOfflineNrPayment(input: OfflinePaymentInput): Promise<RecordResult> {
  await requireCompany(input.companyId);
  const reference = input.reference.trim();
  const key = `payment_cleared:offline_nr:${reference}`;
  const prior = await existingEvent(key);
  if (prior && (prior.companyId !== input.companyId || prior.amountFils !== input.amountFils)) {
    throw new DomainError(
      "PAYMENT_REFERENCE_REUSED",
      409,
      undefined,
      "That payment reference was already recorded for a different company or amount"
    );
  }
  return recordGrowthEvent({
    idempotencyKey: key,
    eventType: "payment_cleared",
    companyId: input.companyId,
    source: "offline_nr",
    sourceRef: reference,
    occurredAt: input.receivedAt,
    actor: input.actor,
    amountFils: input.amountFils,
  });
}

export interface PracticeAgreementInput {
  agreementReference: string;
  firmId?: string | null;
  companyIds: string[];
  receivedAt: Date;
  /** Integer fils for the whole agreement, when known. */
  amountFils?: number | null;
  actor: string | null;
}

export interface PracticeAgreementResult {
  agreementReference: string;
  results: Array<{ companyId: string; inserted: boolean; activated: boolean }>;
}

/**
 * Record a paid practice agreement: one payment_cleared per named covered company. When a firm is
 * given, every named company must be linked to it (active client link or engagement); anything
 * else is refused before any event is written.
 */
export async function recordPracticeAgreementPayment(
  input: PracticeAgreementInput
): Promise<PracticeAgreementResult> {
  const ids = [...new Set(input.companyIds)];
  const reference = input.agreementReference.trim();
  const found = await db
    .select({ id: companies.id })
    .from(companies)
    .where(inArray(companies.id, ids));
  const foundIds = new Set(found.map((c) => c.id));
  const missing = ids.filter((id) => !foundIds.has(id));
  if (missing.length) {
    throw new DomainError("COMPANY_NOT_FOUND", 404, { companyIds: missing }, "Company not found");
  }
  if (input.firmId) {
    const links = await db
      .select({ companyId: firmClientLinks.companyId, status: firmClientLinks.status })
      .from(firmClientLinks)
      .where(eq(firmClientLinks.firmId, input.firmId));
    const engaged = await db
      .select({ companyId: engagements.companyId })
      .from(engagements)
      .where(eq(engagements.firmId, input.firmId));
    const linked = new Set<string>([
      ...links
        .filter((l) => l.status === "active" && l.companyId)
        .map((l) => l.companyId as string),
      ...engaged.map((e) => e.companyId),
    ]);
    const unlinked = ids.filter((id) => !linked.has(id));
    if (unlinked.length) {
      throw new DomainError(
        "COMPANY_NOT_LINKED_TO_FIRM",
        422,
        { companyIds: unlinked },
        "Every covered company must be a client of the firm"
      );
    }
  }
  const results: PracticeAgreementResult["results"] = [];
  for (const companyId of ids) {
    const r = await recordGrowthEvent({
      idempotencyKey: `payment_cleared:practice:${reference}:${companyId}`,
      eventType: "payment_cleared",
      companyId,
      firmId: input.firmId ?? null,
      source: "practice_agreement",
      sourceRef: reference,
      occurredAt: input.receivedAt,
      actor: input.actor,
      amountFils: input.amountFils ?? null,
    });
    results.push({ companyId, ...r });
  }
  return { agreementReference: reference, results };
}

/** A full refund of a cleared payment. Matched to the payment by source + reference. Never throws. */
export function recordPaymentRefundedSafe(input: {
  companyId: string;
  source: "stripe" | "offline_nr" | "practice_agreement";
  /** Reference of the refunded payment (e.g. the Stripe invoice id). */
  paymentRef: string;
  occurredAt: Date;
  amountFils?: number | null;
  actor?: string | null;
}): Promise<RecordResult | null> {
  return recordGrowthEventSafe({
    idempotencyKey: `payment_refunded:${input.source}:${input.paymentRef}`,
    eventType: "payment_refunded",
    companyId: input.companyId,
    source: input.source,
    sourceRef: input.paymentRef,
    occurredAt: input.occurredAt,
    actor: input.actor ?? null,
    amountFils: input.amountFils ?? null,
  });
}

/** The company's paying subscription ended and no payer remains. Never throws. */
export function recordEntityLostSafe(input: {
  companyId: string;
  source: string;
  sourceRef: string;
  occurredAt: Date;
  actor?: string | null;
}): Promise<RecordResult | null> {
  return recordGrowthEventSafe({
    idempotencyKey: `entity_lost:${input.source}:${input.sourceRef}`,
    eventType: "entity_lost",
    companyId: input.companyId,
    source: input.source,
    sourceRef: input.sourceRef,
    occurredAt: input.occurredAt,
    actor: input.actor ?? null,
  });
}

/** Admin correction: reverses a counted activation with a mandatory reason. Replays by reference. */
export async function recordAdminCorrection(input: {
  companyId: string;
  reference: string;
  reason: string;
  effectiveAt: Date;
  actor: string | null;
}): Promise<RecordResult> {
  await requireCompany(input.companyId);
  return recordGrowthEvent({
    idempotencyKey: `correction:${input.companyId}:${input.reference.trim()}`,
    eventType: "correction",
    companyId: input.companyId,
    source: "admin",
    sourceRef: input.reference.trim(),
    occurredAt: input.effectiveAt,
    actor: input.actor,
    reason: input.reason.trim(),
  });
}
