/**
 * A2: the lifecycle of a company's legal entity at its e-invoicing partner.
 *
 *   onboarding_requested -> identity_checked -> partner_linked -> sandbox_verified
 *     -> production_enabled          (any state -> suspended; suspended resumes to where it was)
 *
 * Every change is one append-only row in einvoice_lifecycle_events (actor, reason, time); the
 * latest row is the state. Production dispatch is refused unless the entity is
 * production_enabled, and nothing is dispatched while it is suspended. The partner link and
 * the EmaraTax appointment are evidence this module reads (einvoice_legal_entities and
 * einvoice_asp_appointments); it does not duplicate them.
 */
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { db } from "../../../db";
import {
  EINVOICE_LIFECYCLE_STATES,
  companies,
  einvoiceAspAppointments,
  einvoiceExchangeDocuments,
  einvoiceLifecycleEvents,
  type EInvoiceLifecycleEvent,
  type EInvoiceLifecycleState,
} from "../../../../shared/schema";
import { DomainError } from "../../../errors";
import { getLegalEntity, companyTin } from "../legal-entities";
import type { EInvoiceDb } from "../store";

export type LifecycleState = EInvoiceLifecycleState;
export { EINVOICE_LIFECYCLE_STATES as LIFECYCLE_STATES };

const PROGRESSION: readonly LifecycleState[] = [
  "onboarding_requested",
  "identity_checked",
  "partner_linked",
  "sandbox_verified",
  "production_enabled",
];

export interface LifecycleView {
  state: LifecycleState | null;
  /** The state a suspended entity returns to. */
  resumeTo: LifecycleState | null;
  history: EInvoiceLifecycleEvent[];
}

export function isLifecycleState(value: unknown): value is LifecycleState {
  return (
    typeof value === "string" && (EINVOICE_LIFECYCLE_STATES as readonly string[]).includes(value)
  );
}

export async function getLifecycle(
  companyId: string,
  provider: string,
  conn: EInvoiceDb = db
): Promise<LifecycleView> {
  const history = await conn
    .select()
    .from(einvoiceLifecycleEvents)
    .where(
      and(
        eq(einvoiceLifecycleEvents.companyId, companyId),
        eq(einvoiceLifecycleEvents.provider, provider)
      )
    )
    .orderBy(asc(einvoiceLifecycleEvents.seq));
  const latest = history.at(-1);
  const state = latest && isLifecycleState(latest.toState) ? latest.toState : null;
  let resumeTo: LifecycleState | null = null;
  if (state === "suspended") {
    for (let i = history.length - 1; i >= 0; i--) {
      const s = history[i].toState;
      if (s !== "suspended" && isLifecycleState(s)) {
        resumeTo = s;
        break;
      }
    }
  }
  return { state, resumeTo, history };
}

/** The next states a person may choose from the current one. */
export function allowedTransitions(
  view: Pick<LifecycleView, "state" | "resumeTo">
): LifecycleState[] {
  const { state, resumeTo } = view;
  if (state === null) return ["onboarding_requested"];
  if (state === "suspended") return resumeTo ? [resumeTo] : [];
  const next = PROGRESSION[PROGRESSION.indexOf(state) + 1];
  return [...(next ? [next] : []), "suspended"];
}

function evidenceMissing(what: string): DomainError {
  return new DomainError(
    "EINVOICE_LIFECYCLE_EVIDENCE_MISSING",
    409,
    { requirement: what },
    "The evidence this step needs is not recorded yet."
  );
}

/** The recorded evidence each forward step needs. Resuming from suspension needs none. */
async function assertEvidence(
  to: LifecycleState,
  args: { companyId: string; provider: string; environment: string },
  conn: EInvoiceDb
): Promise<void> {
  const { companyId, provider, environment } = args;
  if (to === "identity_checked") {
    const [company] = await conn
      .select()
      .from(companies)
      .where(eq(companies.id, companyId))
      .limit(1);
    if (!company || !companyTin(company)) throw evidenceMissing("company_tin");
  } else if (to === "partner_linked") {
    const entity = await getLegalEntity(companyId, provider, environment, conn);
    if (entity?.status !== "active") throw evidenceMissing("legal_entity_active");
  } else if (to === "sandbox_verified") {
    const [handedOver] = await conn
      .select({ id: einvoiceExchangeDocuments.id })
      .from(einvoiceExchangeDocuments)
      .where(
        and(
          eq(einvoiceExchangeDocuments.companyId, companyId),
          eq(einvoiceExchangeDocuments.provider, provider),
          eq(einvoiceExchangeDocuments.environment, "sandbox"),
          eq(einvoiceExchangeDocuments.direction, "outbound"),
          eq(einvoiceExchangeDocuments.dispatchState, "handed_over")
        )
      )
      .limit(1);
    if (!handedOver) throw evidenceMissing("sandbox_document_handed_over");
  } else if (to === "production_enabled") {
    const [appointment] = await conn
      .select({
        confirmed: einvoiceAspAppointments.emarataxConfirmedAt,
        revoked: einvoiceAspAppointments.revokedAt,
      })
      .from(einvoiceAspAppointments)
      .where(
        and(
          eq(einvoiceAspAppointments.companyId, companyId),
          eq(einvoiceAspAppointments.provider, provider)
        )
      )
      .limit(1);
    if (!appointment?.confirmed || appointment.revoked)
      throw evidenceMissing("emaratax_appointment");
  }
}

export async function transitionLifecycle(args: {
  companyId: string;
  provider: string;
  environment: string;
  to: LifecycleState;
  reason: string;
  actorUserId?: string | null;
  actorLabel?: string | null;
  evidence?: Record<string, unknown> | null;
}): Promise<EInvoiceLifecycleEvent> {
  const reason = args.reason.trim();
  if (!reason) {
    throw new DomainError(
      "EINVOICE_LIFECYCLE_REASON_REQUIRED",
      422,
      undefined,
      "A reason is required."
    );
  }
  return db.transaction(async (tx) => {
    // One writer per entity: the next state is decided from the history read under this lock.
    await tx.execute(
      sql`SELECT pg_advisory_xact_lock(hashtext(${`einvoice-lifecycle:${args.companyId}:${args.provider}`}))`
    );
    const view = await getLifecycle(args.companyId, args.provider, tx);
    if (!allowedTransitions(view).includes(args.to)) {
      throw new DomainError(
        "EINVOICE_LIFECYCLE_TRANSITION_INVALID",
        409,
        { from: view.state, to: args.to },
        "That step is not available from the current state."
      );
    }
    // Resuming returns to a state whose evidence was already established.
    if (view.state !== "suspended") await assertEvidence(args.to, args, tx);
    const [row] = await tx
      .insert(einvoiceLifecycleEvents)
      .values({
        companyId: args.companyId,
        provider: args.provider,
        environment: args.environment,
        fromState: view.state,
        toState: args.to,
        actorUserId: args.actorUserId ?? null,
        actorLabel: args.actorLabel ?? null,
        reason,
        evidence: args.evidence ?? null,
      })
      .returning();
    return row;
  });
}

/**
 * Dispatch gate. Production needs production_enabled; any environment refuses a suspended
 * entity. An entity with no recorded lifecycle may still use the sandbox.
 */
export async function assertLifecycleAllowsDispatch(
  companyId: string,
  provider: string,
  environment: string,
  conn: EInvoiceDb = db
): Promise<void> {
  const [latest] = await conn
    .select({ toState: einvoiceLifecycleEvents.toState })
    .from(einvoiceLifecycleEvents)
    .where(
      and(
        eq(einvoiceLifecycleEvents.companyId, companyId),
        eq(einvoiceLifecycleEvents.provider, provider)
      )
    )
    .orderBy(desc(einvoiceLifecycleEvents.seq))
    .limit(1);
  const state = latest?.toState ?? null;
  if (state === "suspended") {
    throw new DomainError(
      "EINVOICE_LIFECYCLE_SUSPENDED",
      409,
      { lifecycleState: state },
      "E-invoicing is suspended for this company."
    );
  }
  if (environment === "production" && state !== "production_enabled") {
    throw new DomainError(
      "EINVOICE_LIFECYCLE_NOT_PRODUCTION_ENABLED",
      409,
      { lifecycleState: state ?? "not_started" },
      "E-invoicing is not enabled for production for this company yet."
    );
  }
}
