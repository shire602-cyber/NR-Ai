/**
 * Persisted e-invoice workflow: submit / refresh / cancel with the
 * einvoice_documents row, the legacy invoice columns and the archive kept in
 * step. Shared by the HTTP routes and the "einvoice.retry" background job.
 *
 * E1: every outcome is also written as two tracks (delivery, FTA reporting) with history
 * (history.ts); a provider that needs a linked legal entity (A-Cube) is gated on it; a
 * submission is claimed first so two requests never hand the same invoice to the ASP twice.
 */
import {
  EINVOICE_NOT_REQUIRED,
  EINVOICE_NOT_REQUIRED_MESSAGE,
  isB2cCashSale,
} from "./applicability";
import { randomUUID } from "node:crypto";
import { and, eq, ne, sql } from "drizzle-orm";
import {
  companies,
  auditLogs,
  einvoiceDocuments,
  invoiceLines,
  invoices,
  users,
  type Company,
  type EInvoiceDocument,
  type EInvoiceLegalEntity,
  type Invoice,
} from "../../../shared/schema";
import { db } from "../../db";
import {
  assertCanVerifyEInvoiceTracking,
  canRetryOriginalRejectedNumber,
  needsLegacySubmissionRecovery,
} from "./legacy-tracking";
import { createLogger } from "../../config/logger";
import { DomainError, errorCode } from "../../errors";
import { scopedCompanyPermissionFailure } from "../../middleware/companyRolePolicy";
import { recordAudit } from "../audit.service";
import type {
  EInvoiceProvider,
  EInvoiceProviderContext,
  EInvoiceProviderResult,
  EInvoiceSubmission,
  EInvoiceOutboundIdentity,
} from "../einvoice-provider";
import { getCompanyEInvoiceProvider } from "./providers/company-provider";
import {
  cancelEInvoice,
  prepareEInvoiceSubmission,
  refreshEInvoiceStatus,
  submittedEInvoiceOutcome,
  TRANSIENT_POLL_CODES,
  type EInvoiceUpdate,
  type PreparedSubmission,
  type SubmitErr,
} from "../einvoice-submit.service";
import {
  canTransitionEInvoice,
  EINVOICE_MAX_ATTEMPTS,
  isEInvoiceInFlight,
  nextRetryAt,
} from "../einvoice-status";
import { loadEInvoiceContext } from "./context";
import { invoiceReportingDeadline, invoiceReportingRequired } from "./reporting";
import {
  frozenEInvoiceAmountsMatch,
  frozenEInvoiceDispatchIssue,
  frozenEInvoiceLineCurrencyIssue,
} from "../einvoice.service";
import { PEPPOL_SCHEME_UAE_TIN } from "./pint-ae-codes";
import {
  archiveEInvoiceXml,
  cancelClaimIsLive,
  cancelRefusal,
  documentCancelClaim,
  recordedReportingRequired,
  documentSubmissionMetadata,
  documentSubmissionSnapshot,
  documentValidation,
  dueEInvoiceRetries,
  getEInvoiceDocument,
  isQueuedEInvoiceDocument,
  lockEInvoiceInvoice,
  pinDocumentReporting,
  resetRevisionReporting,
  sha256Hex,
  SUBMISSION_LEASE_MS,
  submissionMayHaveLanded,
  submissionTriedProvider,
  trackedRevisionReporting,
  upsertEInvoiceDocument,
  withCancelClaim,
  withSubmissionPatch,
  type EInvoiceDb,
} from "./store";
import { applyTracks, recordValidationEvent, type HistorySource } from "./history";
import {
  deliveryFromLegacy,
  legacyFromProviderTracks,
  projectEInvoiceLegacyStatus,
  isUnregisteredProvider,
  requiresNewDocument,
  reportingFromEvidence,
  storedReportingEvidence,
  type DeliveryStatus,
  type ReportingStatus,
} from "./tracks";
import { assertLegalEntityCanSend, getLegalEntity, requireCompanyTin } from "./legal-entities";
import { assertLifecycleAllowsDispatch } from "./exchange/lifecycle";
import { first, parseXml, partyPeppolEndpoint, partyVatTrn } from "./dom";
import { claimEInvoiceDocument, notifyOutboundHeld } from "../billing/einvoice-allowance";
import { submissionAppointmentGate, type AppointmentState } from "../einvoice-appointment.service";

const log = createLogger("einvoice-workflow");

type CompanyExtras = Company & {
  peppolScheme?: string | null;
  peppolParticipantId?: string | null;
  einvoiceScope?: string | null;
};

/** Does this provider only transmit for a linked legal entity (A-Cube)? */
export function providerRequiresLegalEntity(provider: EInvoiceProvider): boolean {
  return provider.requiresLegalEntity === true;
}

/**
 * E1 gate (A-Cube): the company's legal entity must be active, and the supplier
 * EndpointID we generate (scheme 0235 + TIN) must be the one the provider linked, or it cannot
 * route it.
 */
async function assertCanTransmit(
  company: CompanyExtras,
  provider: EInvoiceProvider,
  tx: EInvoiceDb,
  lock?: "share"
) {
  if (!providerRequiresLegalEntity(provider)) return null;
  const le = await getLegalEntity(company.id, provider.name, provider.environment, tx, lock);
  const displayName = provider.displayName ?? provider.name;
  assertLegalEntityCanSend(le, displayName);
  // A2: production needs the entity to be production_enabled; a suspended entity sends nowhere.
  await assertLifecycleAllowsDispatch(company.id, provider.name, provider.environment, tx);
  const scheme = company.peppolScheme?.trim() || PEPPOL_SCHEME_UAE_TIN;
  const tin = requireCompanyTin(company);
  if (scheme !== PEPPOL_SCHEME_UAE_TIN || tin !== le?.tin) {
    throw new DomainError(
      "EINVOICE_SUPPLIER_ENDPOINT_MISMATCH",
      422,
      { expected: `${PEPPOL_SCHEME_UAE_TIN}:${le?.tin ?? ""}`, actual: `${scheme}:${tin ?? ""}` },
      `The supplier e-invoicing address on the invoice does not match the TIN linked at ${displayName}.`
    );
  }
  return le ?? null;
}

function providerContext(legalEntity: EInvoiceLegalEntity | null): EInvoiceProviderContext {
  return { legalEntity: legalEntity ? { providerDetails: legalEntity.providerDetails } : null };
}

function entitySourceField(
  entity: EInvoiceLegalEntity | null | undefined,
  field: "sourceName" | "sourceVersion"
): string | null {
  const details = entity?.providerDetails as Record<string, unknown> | null;
  return typeof details?.[field] === "string" ? details[field] : null;
}

const AMBIGUOUS_CODES: ReadonlySet<string> = new Set([
  "TRANSPORT_ERROR",
  "ACUBE_UNAVAILABLE",
  "ACUBE_NO_DOCUMENT_ID",
]);

const RETRYABLE_BEFORE_HANDOFF: ReadonlySet<string> = new Set([
  "ACUBE_AUTH_FAILED",
  "ACUBE_RATE_LIMITED",
]);

/**
 * HTTP-adapter refusals that say the request was not processed. On their own they leave a document
 * resendable; after an ambiguous attempt they say nothing about the earlier request, so they retry
 * while retries remain and then need a link (T-709).
 */
const RETRYABLE_UNPROCESSED: ReadonlySet<string> = new Set([
  "PROVIDER_THROTTLED",
  "PROVIDER_AUTH",
  "PROVIDER_ENDPOINT",
]);

/** The provider's own id for a document it already holds: resume polling it as a normal submission. */
function linkedSubmission(result: EInvoiceProviderResult): EInvoiceProviderResult {
  return {
    providerMessageId: result.providerMessageId,
    status: "submitted",
    detail: null,
    raw: result.raw,
  };
}

export function canRecoverAcubeSubmission(
  invoice: Pick<Invoice, "einvoiceProviderMessageId">,
  doc: EInvoiceDocument | undefined
) {
  return (
    !invoice.einvoiceProviderMessageId &&
    doc?.provider === "acube" &&
    !doc.providerMessageId &&
    (doc.deliveryStatus === "needs_link" ||
      AMBIGUOUS_CODES.has(doc.lastErrorCode ?? "") ||
      submissionMayHaveLanded(doc))
  );
}

function frozenEInvoice(invoice: Invoice, doc: EInvoiceDocument): PreparedSubmission | null {
  const validation = documentValidation(doc) as PreparedSubmission["validation"] | null;
  return validation?.valid &&
    invoice.einvoiceXml &&
    doc.uuid &&
    doc.xmlHash &&
    doc.uuid === invoice.einvoiceUuid &&
    doc.xmlHash === invoice.einvoiceHash &&
    doc.xmlHash === sha256Hex(invoice.einvoiceXml)
    ? {
        ok: true,
        xml: invoice.einvoiceXml,
        uuid: doc.uuid,
        hash: doc.xmlHash,
        documentType: doc.documentType,
        validation,
      }
    : null;
}

function needsLink(): EInvoiceProviderResult {
  return {
    providerMessageId: "",
    status: "submitted",
    delivery: "needs_link",
    reporting: "pending",
    errorCode: "EINVOICE_NEEDS_LINK",
  };
}

function correctionRevision(
  built: PreparedSubmission,
  reportingRequired: boolean | null,
  reportBy: string | null
) {
  return { xml: built.xml, hash: built.hash, uuid: built.uuid, reportingRequired, reportBy };
}

function transportFailure(): EInvoiceProviderResult {
  return {
    providerMessageId: "",
    status: "failed",
    delivery: "delivery_failed",
    errorCode: "TRANSPORT_ERROR",
    detail: "The service provider could not be reached.",
  };
}

type QueueArgs = {
  invoice: Invoice;
  company: Company;
  provider: EInvoiceProvider;
  now?: Date;
  source?: HistorySource;
  regenerate?: boolean;
  actorId?: string | null;
};

type QueueResult =
  | {
      ok: true;
      documentRow: EInvoiceDocument;
      update: { einvoiceStatus: "queued" };
      providerMessageId: null;
    }
  | (SubmitErr & { state?: AppointmentState });

function queued(documentRow: EInvoiceDocument): QueueResult {
  return {
    ok: true,
    documentRow,
    update: { einvoiceStatus: "queued" },
    providerMessageId: null,
  };
}

async function updateInvoiceInTransaction(
  tx: EInvoiceDb,
  invoice: Pick<Invoice, "id" | "companyId">,
  patch: EInvoiceUpdate
) {
  await tx
    .update(invoices)
    .set(patch)
    .where(and(eq(invoices.companyId, invoice.companyId), eq(invoices.id, invoice.id)));
}

/**
 * A retry of a definitively refused number that was stopped before its first claim. No provider
 * has seen this revision, so replacing it still needs the same verified-email authorization and
 * the same provider pins as the retry it replaces. (A correction restores its rejected state in
 * stopQueuedSubmission instead.)
 */
function isStoppedUnsentRefusalRetry(doc: EInvoiceDocument | undefined) {
  const pin = documentSubmissionMetadata(doc);
  return (
    doc?.provider === "acube" &&
    doc.status === "failed" &&
    doc.attempts === 0 &&
    !doc.providerMessageId &&
    !doc.nextRetryAt &&
    !doc.submitClaimedAt &&
    pin?.verifiedEmailRequired === true &&
    !pin.correctionOf
  );
}

/** Validate and freeze the XML, audit history and provider together before reporting it queued. */
export async function enqueueEInvoiceSubmission(args: QueueArgs): Promise<QueueResult> {
  try {
    return await enqueueEInvoiceSubmissionInner(args);
  } catch (err) {
    // A1: an outbound document held at the internal cap is reported to the NR admins (outside
    // the rolled-back transaction); the caller still gets the neutral 409 EINVOICE_ON_HOLD.
    if (errorCode(err) === "EINVOICE_ON_HOLD") {
      await notifyOutboundHeld({ companyId: args.company.id, documentNumber: args.invoice.number });
    }
    throw err;
  }
}

async function enqueueEInvoiceSubmissionInner(args: QueueArgs): Promise<QueueResult> {
  const { provider } = args;
  const now = args.now ?? new Date();
  const source = args.source ?? "user";
  return db.transaction(async (tx) => {
    const fresh = await lockEInvoiceInvoice(args.company.id, args.invoice.id, tx);
    if (!fresh) return { ok: false, status: 404, code: "NOT_FOUND", message: "Invoice not found." };
    const [company] = await tx.select().from(companies).where(eq(companies.id, fresh.companyId));
    if (!company || company.deletedAt)
      return { ok: false, status: 404, code: "NOT_FOUND", message: "Company not found." };
    const existing = await getEInvoiceDocument(company.id, fresh.id, tx);
    const stoppedUnsentRetry = isStoppedUnsentRefusalRetry(existing);
    const definitiveAcubeRefusal =
      canRetryOriginalRejectedNumber(fresh, existing) || stoppedUnsentRetry;
    const verifiedEmailRequired = definitiveAcubeRefusal;
    if (requiresNewDocument(existing)) {
      return {
        ok: false,
        status: 409,
        code: "EINVOICE_NEW_DOCUMENT_REQUIRED",
        message: "This invoice number cannot be sent again.",
      };
    }
    if (
      needsLegacySubmissionRecovery(fresh, existing) ||
      existing?.deliveryStatus === "needs_link" ||
      existing?.providerMessageId ||
      fresh.einvoiceProviderMessageId ||
      (existing?.provider &&
        existing.provider !== "mock" &&
        !existing.nextRetryAt &&
        (AMBIGUOUS_CODES.has(existing.lastErrorCode ?? "") || submissionMayHaveLanded(existing)))
    ) {
      return {
        ok: false,
        status: 409,
        code: "EINVOICE_ALREADY_SUBMITTED",
        message: "Check or link the existing service provider document before sending it again.",
      };
    }
    // A refusal retry that was stopped unsent reads "failed", but replacing it is still an
    // explicit resubmission, exactly as for the rejected row it came from.
    if (
      existing?.provider === "acube" &&
      ((existing.status === "rejected" && (!args.regenerate || !definitiveAcubeRefusal)) ||
        (!args.regenerate && stoppedUnsentRetry))
    ) {
      return {
        ok: false,
        status: 409,
        code: "EINVOICE_NOT_RESUBMITTABLE",
        message:
          "Correct and explicitly resubmit a validation rejection through its original provider.",
      };
    }
    if (
      existing &&
      (isQueuedEInvoiceDocument(existing) || (existing.status === "failed" && existing.nextRetryAt))
    ) {
      const appointment = await submissionAppointmentGate(
        company.id,
        existing.provider ?? provider.name,
        tx
      );
      return appointment ? { ok: false, status: 409, ...appointment } : queued(existing);
    }
    if (existing?.submitClaimedAt) {
      return {
        ok: false,
        status: 409,
        code: "EINVOICE_SUBMISSION_IN_PROGRESS",
        message: "This e-invoice is already being processed.",
      };
    }
    const original = documentSubmissionMetadata(existing);
    const triedProvider = submissionTriedProvider(existing);
    if (
      triedProvider &&
      (existing?.provider !== provider.name ||
        original?.environment !== provider.environment ||
        (providerRequiresLegalEntity(provider) && company.einvoicePartner !== provider.name))
    ) {
      return retryProviderChanged(existing?.provider);
    }
    if (providerRequiresLegalEntity(provider) && company.einvoicePartner !== provider.name) {
      return {
        ok: false,
        status: 409,
        code: "EINVOICE_PROVIDER_NOT_CONFIGURED",
        message: "Select a service provider for this company before submitting.",
      };
    }
    if (
      providerRequiresLegalEntity(provider) &&
      !(await canAuthorizeSubmission(args.actorId ?? null, company.id, tx, verifiedEmailRequired))
    ) {
      return {
        ok: false,
        status: 403,
        code: "PERMISSION_DENIED",
        message: "E-invoice transmission requires permission for this company.",
      };
    }
    if (isB2cCashSale(fresh)) {
      return {
        ok: false,
        status: 409,
        code: EINVOICE_NOT_REQUIRED,
        message: EINVOICE_NOT_REQUIRED_MESSAGE,
      };
    }
    const appointment = await submissionAppointmentGate(company.id, provider.name, tx);
    if (appointment) return { ok: false, status: 409, ...appointment };
    const entity = await assertCanTransmit(company, provider, tx);
    if (
      verifiedEmailRequired &&
      (entity?.tin !== original?.supplierTin ||
        (entity?.legalEntityId ?? null) !== original?.legalEntityId ||
        entitySourceField(entity, "sourceName") !== original?.sourceName)
    )
      return retryProviderChanged(existing?.provider);
    const scope =
      (await provider.getSubmissionScope?.(company.id, providerContext(entity))) ?? null;
    if (
      triedProvider &&
      provider.getSubmissionScope &&
      (!original?.scope || original.scope !== scope)
    ) {
      return retryProviderChanged(existing?.provider);
    }
    if (provider.getSubmissionScope && !scope) {
      return {
        ok: false,
        status: 409,
        code: "EINVOICE_PROVIDER_NOT_CONFIGURED",
        message: "Complete the e-invoicing provider connection before submitting.",
      };
    }
    const current = fresh.einvoiceStatus ?? "not_generated";
    const regenerate =
      providerRequiresLegalEntity(provider) ||
      args.regenerate ||
      current === "rejected" ||
      current === "failed";
    const invoice =
      regenerate && !isEInvoiceInFlight(current)
        ? { ...fresh, einvoiceXml: null, einvoiceHash: null }
        : fresh;
    const lines = await tx
      .select()
      .from(invoiceLines)
      .where(eq(invoiceLines.invoiceId, invoice.id));
    const ctx = await loadEInvoiceContext(invoice, company, lines, tx);
    const built = await prepareEInvoiceSubmission({
      invoice,
      lines,
      company,
      ctx,
      now,
    });
    if (!built.ok) {
      if (built.validation && !existing?.provider) {
        await upsertEInvoiceDocument(
          company.id,
          invoice.id,
          {
            status: existing?.status ?? "generated",
            validation: built.validation,
            validatedAt: now,
          },
          tx
        );
      }
      if (built.validation || built.issues) {
        await recordValidationEvent(
          company.id,
          invoice.id,
          false,
          { source, message: built.message, now },
          tx
        );
      }
      return built;
    }

    const generated = { ...invoice, einvoiceXml: built.xml };
    const currentRequirement = invoiceReportingRequired(generated, company, now);
    // Only a retry of the existing attempt keeps its previous reporting obligation.
    const keepOriginalReporting = triedProvider && !definitiveAcubeRefusal;
    const required = keepOriginalReporting
      ? recordedReportingRequired(existing)
      : currentRequirement;
    const reportBy = keepOriginalReporting
      ? (existing?.reportBy ?? null)
      : required
        ? invoiceReportingDeadline(generated)
        : null;
    // A1: the E-invoicing package counts each document it sends once (a resubmission or retry of
    // the same invoice never counts again); at its internal cap the document is held.
    await claimEInvoiceDocument(tx, company.id, {
      direction: "outbound",
      documentId: invoice.id,
      now,
    });
    await updateInvoiceInTransaction(tx, invoice, {
      einvoiceUuid: built.uuid,
      einvoiceXml: built.xml,
      einvoiceHash: built.hash,
      einvoiceStatus: "queued",
      einvoiceProvider: provider.name,
      einvoiceProviderMessageId: null,
      einvoiceSubmittedAt: null,
      einvoiceStatusDetail: null,
    });
    await recordValidationEvent(company.id, invoice.id, true, { source, now }, tx);
    const doc = await applyTracks(
      company.id,
      invoice.id,
      {
        delivery: "queued",
        reporting: required === false ? "not_required" : "pending",
        providerStatus: null,
        errorCode: null,
        reportBy,
      },
      {
        source,
        provider: provider.name,
        now,
        recordDelivery: true,
        document: {
          status: "generated",
          attempts: 0,
          clearedAt: null,
          deliveredAt: null,
          reportedAt: null,
          submittedAt: null,
          lastError: null,
          nextRetryAt: now,
          rejectionReasons: null,
          provider: provider.name,
          providerMessageId: null,
          documentType: built.documentType,
          uuid: built.uuid,
          xmlHash: built.hash,
          validation: {
            ...built.validation,
            submission: {
              environment: provider.environment,
              operationId: randomUUID(),
              invoiceNumber: invoice.number,
              supplierTin: entity?.tin ?? null,
              supplierTrn: company.trnVatNumber ?? null,
              legalEntityId: entity?.legalEntityId ?? null,
              sourceName: entitySourceField(entity, "sourceName"),
              sourceVersion: entitySourceField(entity, "sourceVersion"),
              scope,
              documentCurrencyLines: built.documentCurrencyLines,
              actorId: args.actorId ?? null,
              providerAttempted: triedProvider,
              ...(required === null ? {} : { reportingRequired: required }),
              verifiedEmailRequired,
              confirmedRevisionHash: original?.confirmedRevisionHash ?? null,
            },
          },
          validatedAt: now,
          submitClaimedAt: null,
        },
      },
      tx
    );
    if (args.actorId) {
      await recordAudit({
        userId: args.actorId,
        companyId: company.id,
        action: args.regenerate ? "invoice.einvoice_resubmit" : "invoice.einvoice_submit",
        entityType: "invoice",
        entityId: invoice.id,
        after: {
          provider: provider.name,
          environment: provider.environment,
          status: "queued",
          reportingRequired: required,
          reportBy,
          xmlHash: built.hash,
        },
        tx,
      });
    }
    return queued(doc);
  });
}

function retryProviderChanged(originalProvider?: string | null): SubmitErr {
  if (isUnregisteredProvider(originalProvider)) {
    return {
      ok: false,
      status: 409,
      code: "EINVOICE_PROVIDER_REMOVED",
      message:
        "A submission of this document was attempted through an e-invoicing provider that is no longer supported. It needs manual reconciliation: contact support.",
    };
  }
  return {
    ok: false,
    status: 409,
    code: "EINVOICE_RETRY_PROVIDER_CHANGED",
    message: "Restore the original e-invoicing provider connection before retrying this invoice.",
  };
}

function eligibleSubmission(doc: EInvoiceDocument | undefined, now: Date): doc is EInvoiceDocument {
  return (
    !!doc &&
    (doc.status === "generated" || doc.status === "failed") &&
    !!doc.nextRetryAt &&
    doc.nextRetryAt <= now &&
    (!doc.submitClaimedAt || doc.submitClaimedAt.getTime() <= now.getTime() - SUBMISSION_LEASE_MS)
  );
}

async function claimQueuedSubmission(
  candidate: EInvoiceDocument,
  provider: EInvoiceProvider,
  now: Date
) {
  return db.transaction(async (tx) => {
    const invoice = await lockEInvoiceInvoice(candidate.companyId, candidate.invoiceId, tx);
    if (!invoice) return null;
    const doc = await getEInvoiceDocument(invoice.companyId, invoice.id, tx, "skip-locked");
    if (!eligibleSubmission(doc, now)) return null;
    const metadata = documentSubmissionMetadata(doc);
    if (
      !metadata?.operationId ||
      metadata.operationId !== documentSubmissionMetadata(candidate)?.operationId ||
      doc.provider !== provider.name ||
      metadata.environment !== provider.environment
    )
      return null;

    if (doc.providerMessageId || invoice.einvoiceProviderMessageId) {
      await upsertEInvoiceDocument(
        invoice.companyId,
        invoice.id,
        { nextRetryAt: null, submitClaimedAt: null },
        tx
      );
      return null;
    }
    const ambiguous =
      !!doc.submitClaimedAt ||
      AMBIGUOUS_CODES.has(doc.lastErrorCode ?? "") ||
      submissionMayHaveLanded(doc);
    let built = frozenEInvoice(invoice, doc);
    if (!built) {
      await stopQueuedSubmission(tx, invoice, "EINVOICE_SCHEMA_INVALID", now, ambiguous);
      return null;
    }
    if (unissuedInvoice(invoice) && !ambiguous) {
      await stopQueuedSubmission(tx, invoice, unissuedInvoiceCode(invoice), now);
      return null;
    }
    // Only a snapshot no provider has seen may be replaced.
    // An authorized correction or definitive-refusal retry is enqueued with providerAttempted
    // copied from its predecessor, but the new revision itself has not been sent: enqueue sets
    // verifiedEmailRequired only for those, and attempts stays 0 until this first claim.
    const initialVerifiedRevision = metadata.verifiedEmailRequired === true && doc.attempts === 0;
    let rebuilt = false;
    if (!ambiguous && (!submissionTriedProvider(doc) || initialVerifiedRevision)) {
      const lines = await tx
        .select()
        .from(invoiceLines)
        .where(eq(invoiceLines.invoiceId, invoice.id));
      if (frozenEInvoiceAmountsMatch(built.xml, invoice, lines)) {
        const outdated = frozenEInvoiceLineCurrencyIssue(built.xml);
        if (outdated) {
          await stopQueuedSubmission(tx, invoice, outdated, now);
          return null;
        }
      } else {
        const [company] = await tx
          .select()
          .from(companies)
          .where(eq(companies.id, invoice.companyId));
        if (!company || company.deletedAt) {
          await stopQueuedSubmission(tx, invoice, "EINVOICE_PROVIDER_NOT_CONFIGURED", now);
          return null;
        }
        const draft = { ...invoice, einvoiceStatus: "generated" as const, einvoiceXml: null };
        const ctx = await loadEInvoiceContext(draft, company, lines, tx);
        const replacement = await prepareEInvoiceSubmission({
          invoice: draft,
          lines,
          company,
          ctx,
          now,
        });
        if (!replacement.ok) {
          await stopQueuedSubmission(tx, invoice, replacement.code, now);
          return null;
        }
        built = replacement;
        rebuilt = true;
        await updateInvoiceInTransaction(tx, invoice, {
          einvoiceStatus: "queued",
          einvoiceXml: built.xml,
          einvoiceHash: built.hash,
          einvoiceUuid: built.uuid,
        });
      }
    }

    const attempt = doc.attempts + 1;
    await applyTracks(
      invoice.companyId,
      invoice.id,
      { delivery: "sending" },
      {
        source: "job",
        provider: provider.name,
        now,
        recordDelivery: true,
        document: {
          attempts: attempt,
          submitClaimedAt: now,
          ...(rebuilt
            ? {
                uuid: built.uuid,
                xmlHash: built.hash,
                documentType: built.documentType,
                validatedAt: now,
              }
            : {}),
          // A correction queued before this field was introduced still freezes the candidate
          // in the claim transaction, which commits before any provider request.
          ...(rebuilt || (metadata.correctionOf && !metadata.correctionCandidate)
            ? {
                validation: {
                  ...built.validation,
                  submission: {
                    ...documentSubmissionSnapshot(doc),
                    ...(rebuilt ? { documentCurrencyLines: built.documentCurrencyLines } : {}),
                    ...(metadata.correctionOf
                      ? {
                          correctionCandidate: correctionRevision(
                            built,
                            recordedReportingRequired(doc),
                            doc.reportBy
                          ),
                        }
                      : {}),
                  },
                },
              }
            : {}),
        },
      },
      tx
    );
    return {
      invoice,
      scope: metadata.scope,
      operationId: metadata.operationId,
      invoiceNumber: metadata.invoiceNumber ?? invoice.number,
      attempt,
      ambiguous,
      built,
    };
  });
}

type SubmissionClaim = NonNullable<Awaited<ReturnType<typeof claimQueuedSubmission>>>;

function holdsSubmissionClaim(
  current: EInvoiceDocument | undefined,
  claim: SubmissionClaim
): current is EInvoiceDocument {
  return (
    !!current?.submitClaimedAt &&
    !current.providerMessageId &&
    current.attempts === claim.attempt &&
    documentSubmissionMetadata(current)?.operationId === claim.operationId
  );
}

function unissuedInvoice(invoice: Invoice) {
  return invoice.status === "void" || invoice.status === "draft" || invoice.status === "cancelled";
}

function unissuedInvoiceCode(invoice: Invoice) {
  return invoice.status === "draft" ? "EINVOICE_INVOICE_NOT_ISSUED" : "EINVOICE_INVOICE_VOID";
}

type SubmissionDispatch = {
  result: EInvoiceProviderResult;
  providerAttempted: boolean;
  /** The claim followed an attempt that may have reached the provider (set by the worker). */
  claimAmbiguous?: boolean;
  /** The id came from a 409 body and was verified at dispatch; persist re-checks duplicates. */
  adoptedFromConflict?: boolean;
};

function blockedSubmission(claim: SubmissionClaim, errorCode: string): SubmissionDispatch {
  return {
    providerAttempted: false,
    result: claim.ambiguous
      ? needsLink()
      : {
          providerMessageId: "",
          status: "failed",
          delivery: "delivery_failed",
          errorCode,
        },
  };
}

async function canAuthorizeSubmission(
  actorId: string | null,
  companyId: string,
  tx: EInvoiceDb,
  requireVerified = false
) {
  if (!actorId) return false;
  const [actor] = await tx
    .select({
      id: users.id,
      isAdmin: users.isAdmin,
      userType: users.userType,
      firmRole: users.firmRole,
      emailVerified: users.emailVerified,
    })
    .from(users)
    .where(eq(users.id, actorId))
    .for("share");
  return (
    !!actor &&
    (!requireVerified || !!actor.emailVerified) &&
    !(await scopedCompanyPermissionFailure(actor, companyId, "tax.submit", tx, "share"))
  );
}

/** Lock the authority rows until the provider operation returns so revocation and dispatch are ordered. */
async function dispatchQueuedSubmission(
  claim: SubmissionClaim,
  provider: EInvoiceProvider,
  now: Date
) {
  return db.transaction(async (tx) => {
    const { companyId, id } = claim.invoice;
    const current = await getEInvoiceDocument(companyId, id, tx, "update");
    if (!holdsSubmissionClaim(current, claim)) return null;
    const metadata = documentSubmissionMetadata(current)!;
    const [invoice] = await tx
      .select()
      .from(invoices)
      .where(and(eq(invoices.companyId, companyId), eq(invoices.id, id)));
    if (!invoice || invoice.einvoiceProviderMessageId || invoice.einvoiceHash !== claim.built.hash)
      return null;
    const [company] = await tx
      .select()
      .from(companies)
      .where(eq(companies.id, companyId))
      .for("share");
    if (!company || company.deletedAt)
      return blockedSubmission(claim, "EINVOICE_PROVIDER_NOT_CONFIGURED");

    // Looking up this exact frozen A-Cube document is read-only. Current dispatch rights and the
    // currently selected partner control a new POST, not recovery of a previous handoff.
    if (claim.ambiguous && provider.name === "acube") {
      const found = await lookupAcubeSubmission(provider, invoice, current, claim.built);
      return {
        providerAttempted: false,
        result: found ?? (nextRetryAt(claim.attempt, now) ? transportFailure() : needsLink()),
      } satisfies SubmissionDispatch;
    }
    if (unissuedInvoice(invoice)) return blockedSubmission(claim, unissuedInvoiceCode(invoice));
    const dispatchIssue = frozenEInvoiceDispatchIssue(claim.built.xml);
    if (dispatchIssue) return blockedSubmission(claim, dispatchIssue);

    let context: EInvoiceProviderContext | undefined;
    if (providerRequiresLegalEntity(provider)) {
      if (company.einvoicePartner !== provider.name || invoice.number !== metadata.invoiceNumber) {
        return blockedSubmission(claim, "EINVOICE_PROVIDER_NOT_CONFIGURED");
      }
      if (
        !(await canAuthorizeSubmission(
          metadata.actorId,
          company.id,
          tx,
          metadata.verifiedEmailRequired
        ))
      ) {
        return blockedSubmission(claim, "PERMISSION_DENIED");
      }
      try {
        const entity = await assertCanTransmit(company, provider, tx, "share");
        if (
          entity?.tin !== metadata.supplierTin ||
          (entity?.legalEntityId ?? null) !== metadata.legalEntityId
        ) {
          return blockedSubmission(claim, "EINVOICE_SUPPLIER_ENDPOINT_MISMATCH");
        }
        context = providerContext(entity);
      } catch (err) {
        if (!(err instanceof DomainError)) throw err;
        return blockedSubmission(claim, err.code);
      }
    }
    const appointment = await submissionAppointmentGate(companyId, provider.name, tx);
    if (appointment) return blockedSubmission(claim, appointment.code);
    if (
      provider.getSubmissionScope &&
      (!metadata.scope ||
        (await provider.getSubmissionScope(company.id, context)) !== metadata.scope)
    )
      return blockedSubmission(claim, "EINVOICE_PROVIDER_NOT_CONFIGURED");
    if (
      claim.ambiguous &&
      providerRequiresLegalEntity(provider) &&
      (!claim.scope || claim.attempt > EINVOICE_MAX_ATTEMPTS)
    ) {
      return { providerAttempted: false, result: needsLink() } satisfies SubmissionDispatch;
    }
    const sent = await sendQueuedSubmission(
      tx,
      claim,
      provider,
      context,
      now,
      metadata.documentCurrencyLines
    );
    return {
      providerAttempted: true,
      result: sent.result,
      adoptedFromConflict: sent.adoptedFromConflict,
    } satisfies SubmissionDispatch;
  });
}

async function stopQueuedSubmission(
  tx: EInvoiceDb,
  invoice: Invoice,
  code: string,
  now: Date,
  ambiguous = false
) {
  const status = ambiguous ? "submitted" : "failed";
  const held = ambiguous ? await getEInvoiceDocument(invoice.companyId, invoice.id, tx) : undefined;
  await applyTracks(
    invoice.companyId,
    invoice.id,
    {
      delivery: ambiguous ? "needs_link" : "delivery_failed",
      errorCode: ambiguous ? "EINVOICE_NEEDS_LINK" : code,
    },
    {
      source: "job",
      now,
      document: {
        status,
        nextRetryAt: null,
        submitClaimedAt: null,
        // Sticky (T-709): a document stopped after an uncertain attempt stays held for the operator.
        ...(held?.provider && held.provider !== "mock" && documentSubmissionMetadata(held)
          ? { validation: withSubmissionPatch(held, { mayHaveLanded: true }) }
          : {}),
      },
    },
    tx
  );
  await updateInvoiceInTransaction(tx, invoice, { einvoiceStatus: status });
}

async function sendQueuedSubmission(
  tx: EInvoiceDb,
  claim: SubmissionClaim,
  provider: EInvoiceProvider,
  context: EInvoiceProviderContext | undefined,
  now: Date,
  documentCurrencyLines: EInvoiceSubmission["documentCurrencyLines"]
): Promise<{ result: EInvoiceProviderResult; adoptedFromConflict: boolean }> {
  const { invoice, built } = claim;
  const submission: EInvoiceSubmission = {
    invoiceId: invoice.id,
    companyId: invoice.companyId,
    invoiceNumber: claim.invoiceNumber,
    uuid: built.uuid,
    xml: built.xml,
    documentType: built.documentType ?? undefined,
    documentCurrencyLines,
    scopeFingerprint: claim.scope ?? undefined,
    context,
  };
  // A provider with no read-only lookup (the HTTP adapter) needs the same "may have landed"
  // handling as A-Cube; only the mock provider keeps its own simple retry.
  const tracksAmbiguity = providerRequiresLegalEntity(provider) || provider.name !== "mock";
  let result = await provider.submit(submission).catch(transportFailure);
  let adoptedFromConflict = false;
  if (
    result.errorCode === "PROVIDER_CONFLICT" &&
    result.providerMessageId &&
    claim.ambiguous &&
    tracksAmbiguity
  ) {
    // The id in a 409 body is only the provider talking: adopt it only if one read-only lookup
    // proves it names a live document; otherwise hold the document for the operator.
    const proven = provider.verifyDocument
      ? await provider
          .verifyDocument(result.providerMessageId, {
            invoiceNumber: claim.invoiceNumber,
            uuid: built.uuid,
          })
          .catch(() => null)
      : null;
    // T-790: the same duplicate check as an operator link (across companies for deployment-wide
    // credentials); a document another invoice already holds falls back to needs_link.
    if (
      !proven ||
      proven.providerMessageId !== result.providerMessageId ||
      (await providerDocumentAlreadyAdopted(tx, provider, invoice, result.providerMessageId))
    ) {
      result = { ...result, providerMessageId: "" };
    } else {
      adoptedFromConflict = true;
    }
  }
  return {
    result: interpretSubmitResult(result, {
      claimAmbiguous: claim.ambiguous,
      tracksAmbiguity,
      attempt: claim.attempt,
      now,
    }),
    adoptedFromConflict,
  };
}

/** One lock key per provider document, shared by the operator link and the 409 auto-adopt. */
async function lockProviderDocument(
  tx: Pick<typeof db, "execute">,
  provider: EInvoiceProvider,
  companyId: string,
  providerMessageId: string
) {
  // Deployment-wide credentials (no submission scope): the lock must not be per company.
  const key = JSON.stringify([
    provider.getSubmissionScope ? companyId : null,
    provider.name,
    provider.environment,
    providerMessageId,
  ]);
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`);
}

/**
 * What a provider's answer to a dispatched submission means for the document (pure; T-709).
 * `claimAmbiguous`: an earlier attempt may have reached the provider (sticky flag, a retryable
 * transport code, or a worker that died after its claim).
 */
export function interpretSubmitResult(
  result: EInvoiceProviderResult,
  ctx: { claimAmbiguous: boolean; tracksAmbiguity: boolean; attempt: number; now: Date }
): EInvoiceProviderResult {
  const { claimAmbiguous, tracksAmbiguity, attempt, now } = ctx;
  if (result.numberAlreadyHeld) return needsLink();
  if (result.errorCode === "PROVIDER_CONFLICT") {
    // A 409 on a fresh send is a refusal of the document. After an ambiguous attempt it means the
    // ASP most likely holds it: adopt the id its answer carries, else ask the operator to link it.
    if (!claimAmbiguous || !tracksAmbiguity) return { ...result, providerMessageId: "" };
    return result.providerMessageId ? linkedSubmission(result) : needsLink();
  }
  if (result.providerMessageId) return result;
  if (claimAmbiguous && tracksAmbiguity) {
    // A later failed replay says nothing about whether the original request was accepted.
    const code = result.errorCode ?? "";
    const retryable =
      AMBIGUOUS_CODES.has(code) ||
      RETRYABLE_BEFORE_HANDOFF.has(code) ||
      RETRYABLE_UNPROCESSED.has(code);
    return retryable && nextRetryAt(attempt, now) ? transportFailure() : needsLink();
  }
  if (result.status !== "failed" && result.status !== "rejected") return transportFailure();
  if (AMBIGUOUS_CODES.has(result.errorCode ?? "") && !nextRetryAt(attempt, now) && tracksAmbiguity)
    return needsLink();
  return result;
}

function reportingForResult(
  provider: string,
  required: boolean,
  result: EInvoiceProviderResult,
  previous?: string | null
): ReportingStatus {
  const legacyConfirmation =
    provider !== "acube" && result.reporting == null && result.status === "cleared"
      ? "reported"
      : undefined;
  return reportingFromEvidence(provider, required, result.reporting, legacyConfirmation, previous);
}

async function persistSubmissionOutcome(args: {
  invoice: Invoice;
  current: EInvoiceDocument;
  built: PreparedSubmission;
  provider: EInvoiceProvider;
  dispatch: SubmissionDispatch;
  source: HistorySource;
  now: Date;
  tx: EInvoiceDb;
}) {
  const { invoice, current, built, provider, dispatch, source, now, tx } = args;
  const metadata = documentSubmissionMetadata(current);
  const r: EInvoiceProviderResult = dispatch.result;
  const required = recordedReportingRequired(current);
  const delivery: DeliveryStatus = r.delivery ?? deliveryFromLegacy(r.status);
  const reporting = reportingForResult(
    provider.name,
    required !== false,
    r,
    storedReportingEvidence(current)
  );
  const status = r.delivery
    ? legacyFromProviderTracks(provider.name, r.providerStatus, delivery, reporting)
    : projectEInvoiceLegacyStatus(provider.name, r.providerStatus, r.status, reporting);
  const result = submittedEInvoiceOutcome(
    built,
    provider,
    { ...r, status },
    current.attempts - 1,
    now
  );
  const failed =
    delivery === "delivery_failed" || delivery === "rejected" || reporting === "report_failed";
  const errorCode =
    r.errorCode ??
    (delivery === "rejected"
      ? "EINVOICE_VALIDATION"
      : reporting === "report_failed"
        ? "EINVOICE_REPORT_FAILED"
        : "TRANSPORT_ERROR");
  const retry =
    !r.providerMessageId &&
    (!providerRequiresLegalEntity(provider) ||
      AMBIGUOUS_CODES.has(errorCode) ||
      RETRYABLE_BEFORE_HANDOFF.has(errorCode));
  // T-709: sticky "the ASP may hold this document". Set when a dispatched attempt ends without an
  // answer or the worker died after its claim; only the operator release clears it.
  const mayHaveLanded =
    provider.name !== "mock" &&
    // Once a provider id is stored the question is settled: the flag only guards "no id yet".
    !r.providerMessageId &&
    (metadata?.mayHaveLanded === true ||
      (dispatch.providerAttempted && AMBIGUOUS_CODES.has(errorCode)) ||
      delivery === "needs_link" ||
      dispatch.claimAmbiguous === true);
  const validationSnapshot = metadata
    ? {
        ...built.validation,
        submission: {
          ...metadata,
          mayHaveLanded,
          // T-790: a stored provider id ends any run of not-found polls.
          notFoundPolls: r.providerMessageId ? 0 : metadata.notFoundPolls,
          providerAttempted:
            dispatch.providerAttempted || submissionTriedProvider(current) || result.handedOver,
          reportingRequired: required,
          correctableRejection: r.correctableRejection === true,
          correctionUncertain: false,
          correctionCandidateHash: null,
          correctionCandidate: null,
          confirmedRevisionHash: metadata.confirmedRevisionHash,
        },
      }
    : current.validation;
  const validation = pinDocumentReporting({ validation: validationSnapshot }, required, null, now);
  const { companyId, id: invoiceId } = invoice;
  await updateInvoiceInTransaction(tx, invoice, result.update);
  const documentRow = await applyTracks(
    companyId,
    invoiceId,
    {
      delivery,
      reporting,
      providerStatus: r.providerStatus ?? null,
      errorCode: failed || delivery === "needs_link" ? errorCode : null,
      errorMessage: failed ? (r.detail ?? null) : null,
    },
    {
      source,
      provider: provider.name,
      now,
      providerObservedAt: r.providerObservedAt ?? null,
      document: {
        ...result.document,
        validation,
        validatedAt: current.validatedAt,
        nextRetryAt: retry ? result.document.nextRetryAt : null,
        submitClaimedAt: null,
      },
    },
    tx
  );
  if (result.handedOver) {
    const archive = {
      companyId,
      invoiceId,
      direction: "outbound" as const,
      documentNumber: metadata?.invoiceNumber ?? invoice.number,
      documentType: built.documentType,
      uuid: built.uuid,
      xml: built.xml,
      provider: provider.name,
      providerMessageId: result.providerMessageId,
      now,
    };
    await archiveEInvoiceXml({ ...archive, kind: "submitted" }, tx);
    if (result.document.status === "cleared") {
      await archiveEInvoiceXml({ ...archive, kind: "cleared" }, tx);
    }
  }
  return { ...result, handedOver: result.handedOver, documentRow };
}

async function processQueuedSubmission(
  candidate: EInvoiceDocument,
  provider: EInvoiceProvider,
  now: Date
) {
  const claim = await claimQueuedSubmission(candidate, provider, now);
  if (!claim) return null;
  const dispatched = await dispatchQueuedSubmission(claim, provider, now);
  if (!dispatched) return null;
  const dispatch: SubmissionDispatch = { ...dispatched, claimAmbiguous: claim.ambiguous };
  const { companyId, id } = claim.invoice;
  const adoptedId = dispatch.adoptedFromConflict ? dispatch.result.providerMessageId : "";
  return db.transaction(async (tx) => {
    // Lock order matches adoptRecoveredEInvoice: the provider-document lock comes first.
    if (adoptedId) await lockProviderDocument(tx, provider, companyId, adoptedId);
    const invoice = await lockEInvoiceInvoice(companyId, id, tx);
    const current = await getEInvoiceDocument(companyId, id, tx, "update");
    if (!invoice || invoice.einvoiceProviderMessageId || !holdsSubmissionClaim(current, claim))
      return null;
    let outcome = dispatch;
    if (adoptedId) {
      // T-790: the id was proven at dispatch, but another invoice may have taken it since.
      if (await providerDocumentAlreadyAdopted(tx, provider, invoice, adoptedId)) {
        outcome = { ...dispatch, result: needsLink(), adoptedFromConflict: false };
      }
    }
    return persistSubmissionOutcome({
      invoice,
      current,
      built: claim.built,
      provider,
      dispatch: outcome,
      source: "job",
      now,
      tx,
    });
  });
}

async function lookupAcubeSubmission(
  provider: EInvoiceProvider,
  invoice: Invoice,
  doc: EInvoiceDocument,
  built: PreparedSubmission
) {
  const metadata = documentSubmissionMetadata(doc);
  if (
    provider.name !== "acube" ||
    doc.provider !== provider.name ||
    doc.invoiceId !== invoice.id ||
    doc.companyId !== invoice.companyId ||
    metadata?.environment !== provider.environment ||
    !provider.lookupSubmission
  )
    return null;
  const result = await provider
    .lookupSubmission({
      invoiceId: invoice.id,
      companyId: invoice.companyId,
      invoiceNumber: metadata.invoiceNumber ?? invoice.number,
      uuid: built.uuid,
      xml: built.xml,
      documentType: built.documentType ?? undefined,
    })
    .catch(() => null);
  return result?.providerMessageId ? result : null;
}

/** The id a not-found-poll hold still carries on the invoice and document, else null (T-709). */
export function providerDocumentMissingId(
  invoice: Pick<Invoice, "einvoiceProviderMessageId">,
  doc: EInvoiceDocument | undefined
): string | null {
  return doc?.deliveryStatus === "needs_link" &&
    doc.lastErrorCode === "EINVOICE_PROVIDER_DOC_MISSING" &&
    !!doc.providerMessageId &&
    doc.providerMessageId === invoice.einvoiceProviderMessageId
    ? doc.providerMessageId
    : null;
}

/**
 * T-790: has another invoice already adopted this provider document id? Providers with a
 * submission scope (A-Cube) keep per-company credentials, so ids only collide inside a company.
 * HTTP adapter credentials are deployment-wide: every company posts to the same ASP account, so
 * an id may be held by ANY company and the check spans all of them. It only answers yes or no,
 * never which company or invoice (tenant A must not learn about tenant B's document).
 */
async function providerDocumentAlreadyAdopted(
  tx: Pick<typeof db, "select">,
  provider: EInvoiceProvider,
  invoice: Pick<Invoice, "id" | "companyId">,
  providerMessageId: string
): Promise<boolean> {
  const [duplicate] = await tx
    .select({ id: einvoiceDocuments.id })
    .from(einvoiceDocuments)
    .where(
      and(
        ...(provider.getSubmissionScope
          ? [eq(einvoiceDocuments.companyId, invoice.companyId)]
          : []),
        ne(einvoiceDocuments.invoiceId, invoice.id),
        eq(einvoiceDocuments.provider, provider.name),
        eq(einvoiceDocuments.providerMessageId, providerMessageId),
        sql`${einvoiceDocuments.validation}->'submission'->>'environment' = ${provider.environment}`
      )
    )
    .limit(1);
  return !!duplicate;
}

/** Adopt a provider reference after a successful, document-specific read-only proof. */
export async function adoptRecoveredEInvoice(args: {
  invoice: Invoice;
  document: EInvoiceDocument;
  provider: EInvoiceProvider;
  result: EInvoiceProviderResult;
  now?: Date;
  actorId?: string;
  /** Audit action for the adoption (an operator link uses its own). */
  auditAction?: string;
}) {
  const { invoice: originalInvoice, document, provider, result } = args;
  const now = args.now ?? new Date();
  const original = documentSubmissionMetadata(document);
  if (
    !original ||
    document.provider !== provider.name ||
    original.environment !== provider.environment ||
    !result.providerMessageId
  )
    return null;
  return db.transaction(async (tx) => {
    await lockProviderDocument(tx, provider, originalInvoice.companyId, result.providerMessageId);
    const invoice = await lockEInvoiceInvoice(originalInvoice.companyId, originalInvoice.id, tx);
    if (!invoice) return null;
    if (args.actorId)
      await assertCanVerifyEInvoiceTracking(args.actorId, invoice.companyId, tx, "share");
    const current = await getEInvoiceDocument(invoice.companyId, invoice.id, tx, "update");
    const metadata = documentSubmissionMetadata(current);
    // T-746: a document whose recorded id the provider stopped recognising (needs_link after
    // repeated not-found polls) keeps that id until an operator proves the replacement here.
    const missingId = providerDocumentMissingId(invoice, current);
    if (invoice.einvoiceProviderMessageId && !missingId) return null;
    if (
      !current ||
      (current.providerMessageId && !missingId) ||
      current.provider !== document.provider ||
      metadata?.operationId !== original.operationId ||
      metadata?.environment !== original.environment ||
      metadata?.scope !== original.scope ||
      current.xmlHash !== document.xmlHash ||
      (current.deliveryStatus !== "needs_link" && !canRecoverAcubeSubmission(invoice, current))
    )
      return null;
    const built = frozenEInvoice(invoice, current);
    if (!built) return null;
    if (await providerDocumentAlreadyAdopted(tx, provider, invoice, result.providerMessageId))
      return null;
    if (args.actorId)
      await tx.insert(auditLogs).values({
        userId: args.actorId,
        companyId: invoice.companyId,
        action: args.auditAction ?? "invoice.einvoice_environment_verified",
        resourceType: "invoice",
        resourceId: invoice.id,
        details: JSON.stringify({
          ...(missingId ? { before: { providerMessageId: missingId } } : {}),
          after: {
            provider: provider.name,
            environment: provider.environment,
            providerMessageId: result.providerMessageId,
          },
        }),
      });
    return persistSubmissionOutcome({
      invoice,
      current,
      built,
      provider,
      dispatch: { result, providerAttempted: false },
      source: "user",
      now,
      tx,
    });
  });
}

export async function recoverAcubeSubmission(
  invoice: Invoice,
  doc: EInvoiceDocument,
  provider: EInvoiceProvider
) {
  if (!canRecoverAcubeSubmission(invoice, doc)) return null;
  const built = frozenEInvoice(invoice, doc);
  if (!built) return null;
  const result = await lookupAcubeSubmission(provider, invoice, doc, built);
  return result ? adoptRecoveredEInvoice({ invoice, document: doc, provider, result }) : null;
}

/** Explicit caller-driven processing still uses the same durable queue and worker claims. */
export async function submitAndPersist(args: QueueArgs) {
  const now = args.now ?? new Date();
  const enqueued = await enqueueEInvoiceSubmission({ ...args, now });
  if (!enqueued.ok) return enqueued;
  return (
    (await processQueuedSubmission(enqueued.documentRow, args.provider, now)) ?? {
      ok: false as const,
      status: 409,
      code: "EINVOICE_SUBMISSION_IN_PROGRESS",
      message: "This e-invoice is queued for processing.",
    }
  );
}

export async function trackedEInvoiceProviderMatches(
  doc: EInvoiceDocument | undefined,
  provider: EInvoiceProvider
): Promise<boolean> {
  const metadata = documentSubmissionMetadata(doc);
  if (doc?.provider !== provider.name || metadata?.environment !== provider.environment)
    return false;
  if (!provider.getSubmissionScope) return true;
  return (
    !!metadata.scope &&
    (await provider.getSubmissionScope(doc.companyId).catch(() => null)) === metadata.scope
  );
}

/** A stored ID can still be read under new credentials when the ASP proves it is this document. */
async function canReadTrackedEInvoice(
  doc: EInvoiceDocument | undefined,
  invoice: Invoice,
  provider: EInvoiceProvider
) {
  const metadata = documentSubmissionMetadata(doc);
  const id = invoice.einvoiceProviderMessageId;
  if (
    !id ||
    doc?.providerMessageId !== id ||
    doc.provider !== provider.name ||
    metadata?.environment !== provider.environment
  )
    return false;
  if (await trackedEInvoiceProviderMatches(doc, provider)) return true;

  if (
    provider.name === "acube" &&
    provider.fetchSource &&
    invoice.einvoiceXml &&
    doc.xmlHash &&
    doc.xmlHash === invoice.einvoiceHash &&
    doc.xmlHash === sha256Hex(invoice.einvoiceXml)
  ) {
    const source = await provider
      .fetchSource(id, { documentType: doc.documentType })
      .catch(() => null);
    return source === invoice.einvoiceXml;
  }
  if (!provider.verifyOutboundDocument) return false;
  const identity = await frozenEInvoiceOwner(invoice, doc, provider);
  return !!identity && provider.verifyOutboundDocument(id, identity).catch(() => false);
}

/** The seller and document number frozen before dispatch, used to verify a sales resource. */
export async function frozenEInvoiceOwner(
  invoice: Invoice,
  doc: EInvoiceDocument,
  provider: EInvoiceProvider
): Promise<EInvoiceOutboundIdentity | null> {
  const metadata = documentSubmissionMetadata(doc);
  if (
    metadata?.environmentVerifiedAt &&
    metadata.invoiceNumber &&
    metadata.supplierTin &&
    doc.invoiceId === invoice.id &&
    doc.companyId === invoice.companyId &&
    doc.provider === provider.name &&
    metadata.environment === provider.environment &&
    invoice.einvoiceXml &&
    doc.xmlHash &&
    doc.xmlHash === invoice.einvoiceHash &&
    doc.xmlHash === sha256Hex(invoice.einvoiceXml)
  ) {
    return {
      documentNumber: metadata.invoiceNumber,
      supplierTin: metadata.supplierTin,
      supplierTrn: metadata.supplierTrn,
      legalEntityId: metadata.legalEntityId,
      sourceName: metadata.sourceName,
      sourceVersion: metadata.sourceVersion,
    };
  }
  const built = frozenEInvoice(invoice, doc);
  if (
    !built ||
    !metadata ||
    doc.invoiceId !== invoice.id ||
    doc.companyId !== invoice.companyId ||
    doc.provider !== provider.name ||
    metadata.environment !== provider.environment
  )
    return null;
  try {
    const root = parseXml(built.xml).documentElement;
    const party = first(root, "cac:AccountingSupplierParty/cac:Party");
    if (!party) return null;
    const supplierEndpoint = partyPeppolEndpoint(party);
    const supplierTin =
      metadata.supplierTin ??
      (supplierEndpoint?.scheme === PEPPOL_SCHEME_UAE_TIN ? supplierEndpoint.value : null);
    const entity = await getLegalEntity(invoice.companyId, provider.name, provider.environment);
    const matchingEntity =
      entity &&
      supplierTin &&
      entity.tin === supplierTin &&
      (!metadata.legalEntityId || entity.legalEntityId === metadata.legalEntityId)
        ? entity
        : null;
    return {
      documentNumber: metadata.invoiceNumber ?? invoice.number,
      supplierEndpoint,
      supplierTin,
      supplierTrn: metadata.supplierTrn ?? partyVatTrn(party),
      legalEntityId: metadata.legalEntityId ?? matchingEntity?.legalEntityId ?? null,
      sourceName: metadata.sourceName ?? entitySourceField(matchingEntity, "sourceName"),
      sourceVersion: metadata.sourceVersion,
    };
  } catch {
    return null;
  }
}

/** A provider that keeps answering "unknown id" for this long, this many times, has lost the document. */
const DOC_MISSING_MIN_AGE_MS = 24 * 60 * 60_000;
const DOC_MISSING_MIN_POLLS = 3;

/** Any successful poll ends a run of consecutive not-found polls. */
function resetNotFoundPolls<V extends { submission?: unknown }>(
  validation: V,
  current: EInvoiceDocument | undefined
): V {
  const held = documentSubmissionMetadata(current);
  // T-790: a successful poll of a document that holds a provider id also settles "may have landed".
  const settle = !!current?.providerMessageId && held?.mayHaveLanded === true;
  if (!held?.notFoundPolls && !settle) return validation;
  const submission = validation.submission;
  return {
    ...validation,
    submission: {
      ...(submission && typeof submission === "object" ? submission : {}),
      notFoundPolls: 0,
      ...(settle ? { mayHaveLanded: false } : {}),
    },
  };
}

/**
 * T-709: count a poll the provider answered "unknown id". A submitted document (never accepted)
 * that the provider has not recognised in 3 consecutive polls over more than 24h since submission
 * is held as needs_link with EINVOICE_PROVIDER_DOC_MISSING: polling stops, the recorded id stays
 * (only an operator link or release replaces it) and the document may have landed.
 */
async function recordProviderDocMissing(args: {
  invoice: Invoice;
  provider: EInvoiceProvider;
  now: Date;
  source: HistorySource;
}) {
  const { invoice, provider, now } = args;
  await db.transaction(async (tx) => {
    const fresh = await lockEInvoiceInvoice(invoice.companyId, invoice.id, tx);
    const current = await getEInvoiceDocument(invoice.companyId, invoice.id, tx, "update");
    const metadata = documentSubmissionMetadata(current);
    if (
      !fresh ||
      !current ||
      !metadata ||
      !fresh.einvoiceProviderMessageId ||
      fresh.einvoiceProviderMessageId !== invoice.einvoiceProviderMessageId ||
      current.providerMessageId !== fresh.einvoiceProviderMessageId ||
      current.provider !== provider.name ||
      metadata.environment !== provider.environment ||
      fresh.einvoiceStatus !== "submitted" ||
      current.deliveryStatus === "needs_link"
    )
      return;
    const polls = metadata.notFoundPolls + 1;
    const since = fresh.einvoiceSubmittedAt ?? current.submittedAt;
    const lost =
      polls >= DOC_MISSING_MIN_POLLS &&
      !!since &&
      now.getTime() - since.getTime() > DOC_MISSING_MIN_AGE_MS;
    if (!lost) {
      await upsertEInvoiceDocument(
        invoice.companyId,
        invoice.id,
        { validation: withSubmissionPatch(current, { notFoundPolls: polls }) },
        tx
      );
      return;
    }
    await applyTracks(
      invoice.companyId,
      invoice.id,
      { delivery: "needs_link", errorCode: "EINVOICE_PROVIDER_DOC_MISSING", errorMessage: null },
      {
        source: args.source,
        provider: provider.name,
        now,
        document: {
          nextRetryAt: null,
          submitClaimedAt: null,
          validation: withSubmissionPatch(current, {
            mayHaveLanded: true,
            notFoundPolls: polls,
            previousProviderMessageId: current.providerMessageId,
          }),
        },
      },
      tx
    );
  });
}

export async function refreshAndPersist(args: {
  invoice: Invoice;
  company: Company;
  provider: EInvoiceProvider;
  now?: Date;
  source?: HistorySource;
  providerEventId?: string | null;
}) {
  const { invoice, company, provider } = args;
  const now = args.now ?? new Date();
  const existing = await getEInvoiceDocument(company.id, invoice.id);
  // T-1050: a cancel is at the provider with no row lock held; its result must not race a refresh.
  if (cancelClaimIsLive(documentCancelClaim(existing), now)) return CANCEL_IN_PROGRESS;
  const { replacesRevision, required, reportBy } = trackedRevisionReporting(invoice, existing);
  if (
    invoice.einvoiceProviderMessageId &&
    !(await canReadTrackedEInvoice(existing, invoice, provider))
  ) {
    return {
      ok: false as const,
      status: 409,
      code: "EINVOICE_PROVIDER_NOT_CONFIGURED",
      message: "Restore the original provider connection to verify this document.",
    };
  }
  const ref = { documentType: existing?.documentType ?? null };
  const acube = provider.name === "acube";
  const verifiedCurrentStatus = projectEInvoiceLegacyStatus(
    provider.name,
    existing?.providerStatus,
    invoice.einvoiceStatus ?? "not_generated",
    replacesRevision ? null : storedReportingEvidence(existing)
  );
  const result = await refreshEInvoiceStatus({
    invoice: { ...invoice, einvoiceStatus: verifiedCurrentStatus },
    provider,
    now,
    ref,
  });
  if (!result.ok) {
    if (result.providerNotFound) {
      await recordProviderDocMissing({ invoice, provider, now, source: args.source ?? "user" });
    }
    return result;
  }
  const r = result.result;
  const delivery: DeliveryStatus = r.delivery ?? deliveryFromLegacy(r.status);
  let reporting = reportingForResult(
    provider.name,
    required !== false,
    r,
    replacesRevision ? null : storedReportingEvidence(existing)
  );
  if (
    required !== false &&
    reporting === "pending" &&
    provider.getReportingStatus &&
    invoice.einvoiceProviderMessageId
  ) {
    try {
      const observed = await provider.getReportingStatus(invoice.einvoiceProviderMessageId, ref);
      reporting = reportingFromEvidence(provider.name, true, observed.reporting, reporting);
    } catch {
      log.warn({ invoiceId: invoice.id }, "E-invoice reporting check failed");
    }
  }
  // Two-track providers drive the legacy status from the tracks; others report it directly.
  const legacy = r.delivery
    ? legacyFromProviderTracks(provider.name, r.providerStatus, delivery, reporting)
    : projectEInvoiceLegacyStatus(
        provider.name,
        r.providerStatus,
        result.update.einvoiceStatus,
        reporting
      );
  const failed =
    delivery === "delivery_failed" || delivery === "rejected" || reporting === "report_failed";
  return db.transaction(async (tx) => {
    const fresh = await lockEInvoiceInvoice(company.id, invoice.id, tx);
    const current = await getEInvoiceDocument(company.id, invoice.id, tx, "update");
    if (cancelClaimIsLive(documentCancelClaim(current), now)) return CANCEL_IN_PROGRESS;
    if (
      !fresh ||
      fresh.einvoiceProviderMessageId !== invoice.einvoiceProviderMessageId ||
      fresh.einvoiceStatus !== invoice.einvoiceStatus ||
      fresh.einvoiceXml !== invoice.einvoiceXml ||
      fresh.einvoiceHash !== invoice.einvoiceHash ||
      fresh.einvoiceUuid !== invoice.einvoiceUuid ||
      current?.xmlHash !== existing?.xmlHash ||
      current?.updatedAt?.getTime() !== existing?.updatedAt?.getTime() ||
      current?.deliveryStatus !== existing?.deliveryStatus ||
      current?.reportingStatus !== existing?.reportingStatus ||
      current?.provider !== existing?.provider ||
      current?.providerMessageId !== existing?.providerMessageId ||
      current?.providerStatus !== existing?.providerStatus ||
      documentSubmissionMetadata(current)?.environment !==
        documentSubmissionMetadata(existing)?.environment ||
      documentSubmissionMetadata(current)?.operationId !==
        documentSubmissionMetadata(existing)?.operationId ||
      !canTransitionEInvoice(verifiedCurrentStatus, legacy)
    ) {
      return {
        ok: false as const,
        status: 409,
        code: "EINVOICE_INVALID_TRANSITION",
        message: "The e-invoice changed during this status check. Refresh and try again.",
      };
    }
    const doc = await applyTracks(
      company.id,
      invoice.id,
      {
        delivery,
        reporting,
        reportBy,
        providerStatus: r.providerStatus ?? null,
        errorCode: failed ? (r.errorCode ?? "EINVOICE_DELIVERY_FAILED") : null,
        errorMessage: failed ? (r.detail ?? null) : null,
      },
      {
        source: args.source ?? "user",
        provider: provider.name,
        providerEventId: args.providerEventId ?? null,
        recordDelivery: !!r.providerStatus && r.providerStatus !== current?.providerStatus,
        providerObservedAt: r.providerObservedAt ?? null,
        now,
        document: {
          ...result.document,
          status: legacy,
          validation: resetNotFoundPolls(
            pinDocumentReporting(
              replacesRevision
                ? { validation: resetRevisionReporting(current, required) }
                : current,
              required,
              null,
              now
            ),
            current
          ),
          ...((acube || replacesRevision) && reporting !== "reported" ? { reportedAt: null } : {}),
          clearedAt:
            legacy === "cleared"
              ? ((storedReportingEvidence(current) === "reported" ? current?.clearedAt : null) ??
                now)
              : result.document.clearedAt,
        },
      },
      tx
    );
    const update: EInvoiceUpdate = {
      ...result.update,
      einvoiceStatus: legacy,
    };
    await updateInvoiceInTransaction(tx, fresh, update);
    const clearedXml = fresh.einvoiceXml;
    if (legacy === "cleared" && clearedXml) {
      await archiveEInvoiceXml(
        {
          companyId: company.id,
          invoiceId: invoice.id,
          direction: "outbound",
          kind: "cleared",
          documentNumber: documentSubmissionMetadata(doc)?.invoiceNumber ?? fresh.number,
          documentType: doc.documentType,
          uuid: fresh.einvoiceUuid,
          xml: clearedXml,
          provider: provider.name,
          providerMessageId: fresh.einvoiceProviderMessageId,
          now,
        },
        tx
      );
    }
    return { ...result, update, documentRow: doc };
  });
}

const CANCEL_IN_PROGRESS = {
  ok: false as const,
  status: 409,
  code: "EINVOICE_CANCEL_IN_PROGRESS",
  message: "A cancellation of this e-invoice is already in progress. Wait a moment and refresh.",
};

type CancelFailure = { ok: false; status: number; code: string; message: string };
type CancelSuccess = { ok: true; update: EInvoiceUpdate; documentRow: EInvoiceDocument };
type CancelResult = CancelSuccess | CancelFailure;

type CancelPlan =
  | { kind: "done"; result: CancelResult }
  | {
      kind: "call";
      operationId: string;
      providerMessageId: string;
      documentType: string | null;
      verifyFirst: boolean;
    };

type CancelOutcome =
  | { kind: "cancelled" }
  | { kind: "refused"; detail: string | null }
  | { kind: "changed"; status: string }
  | { kind: "unknown" };

/** The provider's own word on the document, or null when it could not be asked reliably. */
async function askProviderStatus(
  provider: EInvoiceProvider,
  providerMessageId: string,
  documentType: string | null
): Promise<string | null> {
  if (!provider.capabilities.getStatus) return null;
  try {
    const r = await provider.getStatus(providerMessageId, { documentType });
    if (
      r.providerMessageId !== providerMessageId ||
      r.errorCode === "PROVIDER_DOCUMENT_NOT_FOUND" ||
      (r.errorCode && TRANSIENT_POLL_CODES.has(r.errorCode))
    ) {
      return null;
    }
    return r.status;
  } catch {
    return null;
  }
}

/**
 * Cancel an e-invoice. T-1050: when the provider must be called (a `submitted` document with a
 * provider id), the invoice row lock is NOT held across that call, which can take a minute.
 * Transaction 1 records a cancel claim (operation id and time) in the document's submission JSON;
 * the provider is called with no transaction open; transaction 2 re-locks, confirms the same claim
 * and applies the result. A document that needs no provider call cancels in one transaction.
 * A timeout or crash leaves the claim: after SUBMISSION_LEASE_MS a retry asks the provider for
 * the status first and never re-sends a cancel to a document that is already cancelled.
 */
export async function cancelAndPersist(args: {
  invoice: Invoice;
  company: Company;
  provider: EInvoiceProvider;
  reason: string;
}): Promise<CancelResult> {
  const now = new Date();
  const plan = await db.transaction(async (tx): Promise<CancelPlan> => {
    const invoice = await lockEInvoiceInvoice(args.company.id, args.invoice.id, tx);
    if (!invoice) {
      return {
        kind: "done",
        result: { ok: false, status: 404, code: "NOT_FOUND", message: "Invoice not found." },
      };
    }
    const current = await getEInvoiceDocument(invoice.companyId, invoice.id, tx, "update");
    const refusal = cancelRefusal(
      invoice,
      current,
      needsLegacySubmissionRecovery(invoice, current)
    );
    if (refusal) return { kind: "done", result: { ok: false, ...refusal } };
    const providerMessageId = invoice.einvoiceProviderMessageId || current?.providerMessageId;
    const callsProvider =
      invoice.einvoiceStatus === "submitted" &&
      !!providerMessageId &&
      args.provider.capabilities.cancel;
    if (!callsProvider) {
      // No provider call is made on this path, so the lock is held only for local writes.
      const result = await cancelEInvoice({ ...args, invoice, document: current });
      if (!result.ok) return { kind: "done", result };
      await updateInvoiceInTransaction(tx, invoice, result.update);
      const doc = await applyTracks(
        invoice.companyId,
        invoice.id,
        { delivery: "rejected", errorCode: "EINVOICE_CANCELLED", errorMessage: args.reason },
        { source: "user", provider: args.provider.name, document: result.document },
        tx
      );
      return { kind: "done", result: { ok: true, update: result.update, documentRow: doc } };
    }
    const prior = documentCancelClaim(current);
    if (cancelClaimIsLive(prior, now)) return { kind: "done", result: CANCEL_IN_PROGRESS };
    const operationId = randomUUID();
    await upsertEInvoiceDocument(
      invoice.companyId,
      invoice.id,
      {
        // A submitted invoice with no document row (older data) gets one that says so.
        ...(current ? {} : { status: "submitted" }),
        validation: withCancelClaim(current, {
          operationId,
          claimedAt: now,
          providerMessageId: providerMessageId!,
        }),
      },
      tx
    );
    return {
      kind: "call",
      operationId,
      providerMessageId: providerMessageId!,
      documentType: current?.documentType ?? null,
      verifyFirst: !!prior,
    };
  });
  if (plan.kind === "done") return plan.result;

  // No transaction is open here. Whatever happens, transaction 2 decides from the stored claim.
  const { documentType } = plan;
  let outcome: CancelOutcome;
  const known = await (async (): Promise<CancelOutcome | null> => {
    if (!plan.verifyFirst) return null;
    // An earlier attempt ended without an answer: ask first, never re-send blindly.
    const status = await askProviderStatus(args.provider, plan.providerMessageId, documentType);
    if (status === null) return { kind: "unknown" };
    if (status === "cancelled") return { kind: "cancelled" };
    if (status === "submitted") return null;
    return { kind: "changed", status };
  })();
  if (known) {
    outcome = known;
  } else {
    try {
      const r = await args.provider.cancel(plan.providerMessageId, args.reason);
      if (r.status === "cancelled") {
        outcome = { kind: "cancelled" };
      } else {
        // Some adapters fold a transport failure into a "failed" result; confirm before refusing.
        const status = args.provider.capabilities.getStatus
          ? await askProviderStatus(args.provider, plan.providerMessageId, documentType)
          : "submitted";
        outcome =
          status === null
            ? { kind: "unknown" }
            : status === "cancelled"
              ? { kind: "cancelled" }
              : { kind: "refused", detail: r.detail ?? null };
      }
    } catch {
      outcome = { kind: "unknown" };
    }
  }

  const uncertain = {
    ok: false as const,
    status: 502,
    code: "EINVOICE_CANCEL_UNCERTAIN",
    message:
      "The service provider did not confirm the cancellation. Its status is checked before any retry.",
  };
  if (outcome.kind === "unknown") return uncertain;

  return db.transaction(async (tx): Promise<CancelResult> => {
    const invoice = await lockEInvoiceInvoice(args.company.id, args.invoice.id, tx);
    if (!invoice) return CANCEL_NOT_FOUND;
    const current = await getEInvoiceDocument(invoice.companyId, invoice.id, tx, "update");
    const claim = documentCancelClaim(current);
    // A newer operation owns the document now; this one must not write over it.
    if (!claim || claim.operationId !== plan.operationId) return CANCEL_IN_PROGRESS;
    const release = () =>
      upsertEInvoiceDocument(
        invoice.companyId,
        invoice.id,
        { validation: withCancelClaim(current, null) },
        tx
      );
    if (outcome.kind === "refused") {
      await release();
      return {
        ok: false as const,
        status: 502,
        code: "EINVOICE_CANCEL_FAILED",
        message: outcome.detail ?? "The service provider did not confirm the cancellation.",
      };
    }
    if (outcome.kind === "changed") {
      await release();
      return cancelStateChanged(outcome.status);
    }
    // Cancelled at the provider: the local state must still be the one the claim was made on.
    if (
      invoice.einvoiceStatus !== "submitted" ||
      (invoice.einvoiceProviderMessageId || current?.providerMessageId) !==
        plan.providerMessageId ||
      cancelRefusal(invoice, current, needsLegacySubmissionRecovery(invoice, current))
    ) {
      return cancelStateChanged("cancelled");
    }
    const update: EInvoiceUpdate = {
      einvoiceStatus: "cancelled",
      einvoiceStatusDetail: args.reason,
    };
    await updateInvoiceInTransaction(tx, invoice, update);
    const doc = await applyTracks(
      invoice.companyId,
      invoice.id,
      { delivery: "rejected", errorCode: "EINVOICE_CANCELLED", errorMessage: args.reason },
      {
        source: "user",
        provider: args.provider.name,
        document: {
          status: "cancelled",
          lastError: null,
          nextRetryAt: null,
          validation: withCancelClaim(current, null),
        },
      },
      tx
    );
    return { ok: true as const, update, documentRow: doc };
  });
}

const CANCEL_NOT_FOUND = {
  ok: false as const,
  status: 404,
  code: "NOT_FOUND",
  message: "Invoice not found.",
};

function cancelStateChanged(providerStatus: string) {
  return {
    ok: false as const,
    status: 409,
    code: "EINVOICE_CANCEL_STATE_CHANGED",
    message: `The service provider now reports this e-invoice as ${providerStatus}. Refresh its status.`,
  };
}

/**
 * Send queued documents or recover retryable failures. A fresh process reconstructs all work
 * from Postgres, including uncertain attempts whose worker died after it acquired a claim.
 */
export async function runEInvoiceRetries(
  now?: Date,
  providerFactory?: (doc: EInvoiceDocument) => EInvoiceProvider | Promise<EInvoiceProvider>
): Promise<{ attempted: number; submitted: number }> {
  const due = await dueEInvoiceRetries(now ?? new Date());
  let attempted = 0;
  let submitted = 0;
  for (const doc of due) {
    try {
      const pin = documentSubmissionMetadata(doc);
      if (!doc.provider || !pin?.operationId) {
        // Historic queued work lacks the actor and account authorization needed for an automatic handoff.
        await stopUnpinnedSubmission(doc, now ?? new Date());
        continue;
      }
      const provider = providerFactory
        ? await providerFactory(doc)
        : await getCompanyEInvoiceProvider(doc.companyId, {
            provider: doc.provider,
            environment: pin?.environment,
          });
      const result = await processQueuedSubmission(doc, provider, now ?? new Date());
      if (result) {
        attempted++;
        if (result.handedOver) submitted++;
      }
    } catch {
      log.warn({ invoiceId: doc.invoiceId }, "Could not process queued e-invoice");
      await deferQueuedSubmission(doc, now ?? new Date());
    }
  }
  return { attempted, submitted };
}

async function stopUnpinnedSubmission(candidate: EInvoiceDocument, now: Date) {
  await db.transaction(async (tx) => {
    const invoice = await lockEInvoiceInvoice(candidate.companyId, candidate.invoiceId, tx);
    if (!invoice) return;
    const doc = await getEInvoiceDocument(invoice.companyId, invoice.id, tx, "skip-locked");
    if (!eligibleSubmission(doc, now) || documentSubmissionMetadata(doc)?.operationId) return;
    // An untracked attempt may already have reached a provider. Preserve the hold for investigation.
    if (doc.providerMessageId || invoice.einvoiceProviderMessageId) {
      await upsertEInvoiceDocument(
        invoice.companyId,
        invoice.id,
        { nextRetryAt: null, submitClaimedAt: null },
        tx
      );
      return;
    }
    const ambiguous =
      doc.provider !== "mock" &&
      (doc.attempts > 0 ||
        !!doc.submitClaimedAt ||
        AMBIGUOUS_CODES.has(doc.lastErrorCode ?? "") ||
        submissionMayHaveLanded(doc));
    await stopQueuedSubmission(tx, invoice, "EINVOICE_PROVIDER_NOT_CONFIGURED", now, ambiguous);
  });
}

async function deferQueuedSubmission(candidate: EInvoiceDocument, now: Date) {
  await db.transaction(async (tx) => {
    const invoice = await lockEInvoiceInvoice(candidate.companyId, candidate.invoiceId, tx);
    if (!invoice) return;
    const doc = await getEInvoiceDocument(invoice.companyId, invoice.id, tx, "skip-locked");
    if (
      !eligibleSubmission(doc, now) ||
      documentSubmissionMetadata(doc)?.operationId !==
        documentSubmissionMetadata(candidate)?.operationId
    )
      return;
    if (doc.provider === "acube") {
      const [company] = await tx
        .select({ partner: companies.einvoicePartner, deletedAt: companies.deletedAt })
        .from(companies)
        .where(eq(companies.id, invoice.companyId));
      if (!company || company.deletedAt || company.partner !== doc.provider) {
        const ambiguous =
          !!doc.submitClaimedAt ||
          AMBIGUOUS_CODES.has(doc.lastErrorCode ?? "") ||
          submissionMayHaveLanded(doc);
        await stopQueuedSubmission(tx, invoice, "EINVOICE_PROVIDER_NOT_CONFIGURED", now, ambiguous);
        return;
      }
    } else if (isUnregisteredProvider(doc.provider)) {
      // The provider is no longer in the build: nothing can send this, so stop it for follow-up.
      const ambiguous =
        !!doc.submitClaimedAt ||
        AMBIGUOUS_CODES.has(doc.lastErrorCode ?? "") ||
        submissionMayHaveLanded(doc);
      await stopQueuedSubmission(tx, invoice, "EINVOICE_PROVIDER_NOT_CONFIGURED", now, ambiguous);
      return;
    }
    await upsertEInvoiceDocument(
      invoice.companyId,
      invoice.id,
      {
        nextRetryAt: new Date(now.getTime() + SUBMISSION_LEASE_MS),
      },
      tx
    );
  });
}
