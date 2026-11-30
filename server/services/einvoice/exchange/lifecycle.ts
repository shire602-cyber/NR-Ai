/**
 * A2: the lifecycle of a company's legal entity at its e-invoicing partner.
 *
 *   onboarding_requested -> identity_checked -> partner_linked -> sandbox_verified
 *     -> production_enabled          (any state -> suspended; suspended resumes to where it was)
 *
 * Every change is one append-only row in einvoice_lifecycle_events (actor, reason, time); the
 * latest row is the state. Production dispatch is refused unless the entity is
 * production_enabled, and nothing is dispatched while it is suspended. Enforcement for a company
 * that has no lifecycle row at all is opt-in (EINVOICE_LIFECYCLE_ENFORCE): until it is switched on,
 * a company that has never been through the lifecycle keeps sending as it did before. The partner link and
 * the EmaraTax appointment are evidence this module reads (einvoice_legal_entities and
 * einvoice_asp_appointments); it does not duplicate them.
 */
import { and, asc, desc, eq, isNotNull, sql } from "drizzle-orm";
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
import { rowsOf } from "../../../ledger/tx";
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
    // The latest confirmed appointment decides; a revoked one does not count.
    const [appointment] = await conn
      .select({
        confirmed: einvoiceAspAppointments.emarataxConfirmedAt,
        revoked: einvoiceAspAppointments.revokedAt,
      })
      .from(einvoiceAspAppointments)
      .where(
        and(
          eq(einvoiceAspAppointments.companyId, companyId),
          eq(einvoiceAspAppointments.provider, provider),
          isNotNull(einvoiceAspAppointments.emarataxConfirmedAt)
        )
      )
      .orderBy(
        desc(einvoiceAspAppointments.emarataxConfirmedAt),
        desc(einvoiceAspAppointments.createdAt)
      )
      .limit(1);
    if (!appointment?.confirmed || appointment.revoked)
      throw evidenceMissing("emaratax_appointment");
  }
}

/** Whether this company has ever handed an e-invoice to the provider in production. */
async function hasProductionDispatches(
  companyId: string,
  provider: string,
  conn: Pick<typeof db, "execute">
): Promise<boolean> {
  const rows = await conn.execute(sql`
    SELECT 1 WHERE EXISTS (
      SELECT 1 FROM einvoice_exchange_documents
       WHERE company_id = ${companyId} AND provider = ${provider}
         AND environment = 'production' AND direction = 'outbound'
         AND dispatch_state IN ('queued', 'handed_over', 'unknown')
    ) OR EXISTS (
      SELECT 1 FROM einvoice_documents
       WHERE company_id = ${companyId} AND provider = ${provider}
         AND provider_message_id IS NOT NULL
         AND validation->'submission'->>'environment' = 'production'
    )`);
  return rowsOf<unknown>(rows).length > 0;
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
  /**
   * Operator attestation: take sandbox_verified without a sandbox hand-over on this database
   * (a production deployment usually has its own database and no sandbox evidence). The caller
   * has already checked the actor is an administrator; the reason is the attestation.
   */
  attestSandbox?: boolean;
  /**
   * The first row for a company that already dispatches in production makes the gate apply to it,
   * which stops that production dispatch until production_enabled (the table is append-only).
   * That must be confirmed explicitly; it is not needed once EINVOICE_LIFECYCLE_ENFORCE is on
   * (the gate already applies) or for a company with no production dispatches.
   */
  confirmProductionGate?: boolean;
  env?: NodeJS.ProcessEnv;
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
    if (
      view.state === null &&
      !args.confirmProductionGate &&
      !lifecycleEnforced(args.env) &&
      (await hasProductionDispatches(args.companyId, args.provider, tx))
    ) {
      throw new DomainError(
        "EINVOICE_LIFECYCLE_PRODUCTION_GATE_UNCONFIRMED",
        409,
        { to: args.to },
        "This company already sends live e-invoices; starting the lifecycle stops that until production is enabled. Confirm to proceed."
      );
    }
    if (args.attestSandbox && (args.to !== "sandbox_verified" || view.state !== "partner_linked")) {
      throw new DomainError(
        "EINVOICE_LIFECYCLE_ATTEST_INVALID",
        409,
        { from: view.state, to: args.to },
        "Attestation applies only to the sandbox verification step."
      );
    }
    let attested = false;
    if (view.state === "suspended") {
      // Resuming re-checks the evidence of the state it returns to (an appointment may have
      // been revoked meanwhile). A step that was attested stays attested.
      const prior = [...view.history].reverse().find((e) => e.toState === args.to);
      attested = Boolean((prior?.evidence as { attested?: boolean } | null)?.attested);
      if (!(args.to === "sandbox_verified" && attested)) await assertEvidence(args.to, args, tx);
    } else if (args.attestSandbox) {
      attested = true;
    } else {
      await assertEvidence(args.to, args, tx);
    }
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
        evidence: attested ? { ...(args.evidence ?? {}), attested: true } : (args.evidence ?? null),
      })
      .returning();
    return row;
  });
}

/** Strict gate for every company, including those with no lifecycle row (default off). */
export function lifecycleEnforced(env: NodeJS.ProcessEnv = process.env): boolean {
  return /^(1|true|on|yes)$/i.test((env.EINVOICE_LIFECYCLE_ENFORCE ?? "").trim());
}

/**
 * Dispatch gate. A company with a lifecycle row is gated by its state: a suspended entity sends
 * nowhere and production needs production_enabled. A company with no row keeps its earlier
 * behaviour (no new refusal) unless EINVOICE_LIFECYCLE_ENFORCE is on, when production is refused
 * for it too; the sandbox never needs the lifecycle.
 */
export async function assertLifecycleAllowsDispatch(
  companyId: string,
  provider: string,
  environment: string,
  conn: EInvoiceDb = db,
  env: NodeJS.ProcessEnv = process.env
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
  if (state === null && !lifecycleEnforced(env)) return;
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
