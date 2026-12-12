/**
 * Two-track e-invoice status (E1).
 *
 * UAE e-invoicing has two independent outcomes per document, and A-Cube's docs say to keep them
 * apart: "A document may be delivered while tax reporting is still processing, or one of the two
 * operations may fail independently."
 *
 *   Delivery  (corner 2 -> 3 -> 4, Peppol):  draft -> validated -> queued -> sending -> delivered
 *                                            | delivery_failed | rejected
 *   Reporting (corner 2 -> 5, FTA):          pending -> reported | report_failed, or not_required
 *
 * The legacy single `einvoice_status` (einvoice-status.ts) is still written for older readers and
 * the retry job; it is derived from the two tracks with `legacyFromTracks`.
 */
import type { EInvoiceStatus } from "../einvoice-status";
import { calendarDateKey, uaeToday } from "../../../shared/uae-date";
import { isFifteenDigitTrn } from "../../../shared/uae-trn";

export type DeliveryStatus =
  | "not_applicable"
  | "draft"
  | "validated"
  | "queued"
  | "sending"
  | "delivered"
  | "delivery_failed"
  | "rejected"
  // X6a: an ambiguous transport error, then the ASP said it already holds this number without
  // naming the document. It may well have been delivered and reported: never shown as rejected,
  // never sent again; a person links the provider's document.
  | "needs_link";

export type ReportingStatus = "not_required" | "pending" | "reported" | "report_failed";
export type ReportingObservation = "reported" | "report_failed";

/** A provider acknowledgement distinguishes delivery to the recipient ASP from its decision. */
export function providerRecipientAcknowledgement(
  provider: string | null | undefined,
  status: string | null | undefined
): "received" | "accepted" | null {
  const observed = status?.trim().toLowerCase();
  if (provider === "acube") {
    if (observed === "delivered") return "received";
    if (observed === "accepted") return "accepted";
  }
  return null;
}

export const DELIVERY_STATUSES: DeliveryStatus[] = [
  "draft",
  "validated",
  "queued",
  "sending",
  "delivered",
  "delivery_failed",
  "rejected",
  "needs_link",
];
export const REPORTING_STATUSES: ReportingStatus[] = [
  "not_required",
  "pending",
  "reported",
  "report_failed",
];

export const isDeliveryStatus = (s: unknown): s is DeliveryStatus =>
  typeof s === "string" && (DELIVERY_STATUSES as string[]).includes(s);
export const isReportingStatus = (s: unknown): s is ReportingStatus =>
  typeof s === "string" && (REPORTING_STATUSES as string[]).includes(s);

export function isReportingObservation(status: unknown): status is ReportingObservation {
  return status === "reported" || status === "report_failed";
}

/** Reporting evidence is written as an ISO UTC timestamp when the provider confirms it. */
export const REPORTING_EVIDENCE_TIMESTAMP =
  "^[0-9]{4}-[0-9]{2}-[0-9]{2}T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]([.][0-9]{3})?Z$";
const reportingEvidenceTimestamp = new RegExp(REPORTING_EVIDENCE_TIMESTAMP);

export function reportingEvidenceAt(
  validation: unknown,
  outcome: ReportingObservation
): string | null {
  const value = validation as {
    submission?: { reportingEvidence?: Partial<Record<ReportingObservation, unknown>> };
  } | null;
  const observedAt = value?.submission?.reportingEvidence?.[outcome];
  if (typeof observedAt !== "string" || !reportingEvidenceTimestamp.test(observedAt)) return null;
  const parsed = new Date(observedAt);
  const iso = observedAt.length === 20 ? `${observedAt.slice(0, -1)}.000Z` : observedAt;
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString() === iso ? observedAt : null;
}

/**
 * A provider with no registered module (one removed from the build, never mock/http) can still
 * own rows. Read-side projections stay conservative for them: nothing is inferred as final.
 */
export function isUnregisteredProvider(provider: string | null | undefined): boolean {
  return !!provider && provider !== "acube" && provider !== "mock" && provider !== "http";
}

/**
 * T-746: the operator link / release exits exist only for the generic HTTP adapter ("http" or
 * "http:<mapping>"), whose lookup proof is the typed document id. Every other provider keeps its own
 * stronger recovery (a lookup of the original outbound document).
 */
export function operatorRecoverySupported(provider: string | null | undefined): boolean {
  return provider === "http" || !!provider?.startsWith("http:");
}

/** A-Cube's "reported" is never inferred from the stored status alone. */
export function storedReportingEvidence(
  doc:
    | { provider?: string | null; reportingStatus?: string | null; validation?: unknown }
    | null
    | undefined,
  provider = doc?.provider
): ReportingObservation | null {
  const status = doc?.reportingStatus;
  return isReportingObservation(status) &&
    !(provider === "acube" && status === "reported") &&
    (!isUnregisteredProvider(provider) || reportingEvidenceAt(doc?.validation, status))
    ? status
    : null;
}

/** Delivery states in which the ASP holds the document (no new submission). */
export function isDeliveryInFlight(s: string | null | undefined): boolean {
  return s === "queued" || s === "sending" || s === "delivered" || s === "needs_link";
}

export function deliveryFromLegacy(status: string | null | undefined): DeliveryStatus {
  switch (status) {
    case "generated":
      return "validated";
    case "queued":
    case "submitted":
      return "queued";
    case "accepted":
    case "cleared":
      return "delivered";
    case "rejected":
    case "cancelled":
      return "rejected";
    case "failed":
      return "delivery_failed";
    default:
      return "draft";
  }
}

/** The obligation supplies a fallback only when the provider has not confirmed an outcome. */
export function reportingFromEvidence(
  provider: string | null | undefined,
  required: boolean,
  ...observations: Array<string | null | undefined>
): ReportingStatus {
  for (const status of observations) {
    // A-Cube's prior reported snapshots established TDD availability only.
    if (status === "report_failed" || (status === "reported" && provider !== "acube"))
      return status;
  }
  return required ? "pending" : "not_required";
}

/** Correct historical statuses that treated a receipt or the availability of a TDD as final. */
export function projectEInvoiceLegacyStatus<T extends string>(
  provider: string | null | undefined,
  providerStatus: string | null | undefined,
  status: T | null | undefined,
  reportingStatus?: string | null
): T | "not_generated" | "submitted" | "accepted" {
  const stored = status ?? "not_generated";
  if (stored !== "accepted" && stored !== "cleared") return stored;
  const observed = providerStatus?.trim().toLowerCase();
  if (provider === "acube") {
    return observed === "accepted" ? "accepted" : "submitted";
  }
  if (isUnregisteredProvider(provider) && observed === "delivery_success") return "submitted";
  if (stored === "cleared" && reportingStatus !== "reported") return "accepted";
  return stored;
}

/**
 * The two tracks and the report-by deadline of one invoice, derived from its stored e-invoice
 * document (if any), its legacy status and whether FTA reporting is required. Shared by the
 * per-invoice status view and the invoice-list compliance pills so both always agree (X6d).
 */
/** Receipt authority must agree across the invoice and the provider document. */
export function conflictingProviderReceipt(
  invoice: { einvoiceProvider?: string | null; einvoiceProviderMessageId?: string | null },
  doc?: { provider?: string | null; providerMessageId?: string | null } | null
): boolean {
  const { einvoiceProvider: provider, einvoiceProviderMessageId: id } = invoice;
  return Boolean(
    (id && doc?.providerMessageId && id !== doc.providerMessageId) ||
    ((id || doc?.providerMessageId) && provider && doc?.provider && provider !== doc.provider)
  );
}

export function deriveInvoiceTracks(args: {
  invoiceStatus: string | null | undefined;
  legacyStatus: string | null | undefined;
  provider?: string | null;
  providerMessageId?: string | null;
  doc: {
    provider?: string | null;
    providerMessageId?: string | null;
    providerStatus?: string | null;
    deliveryStatus?: string | null;
    reportingStatus?: string | null;
    validation?: unknown;
  } | null;
  obligation: {
    required: boolean;
    known: boolean;
    /** The stored report-by date: an ESTIMATE (see estimateReportByDate), never a statutory deadline. */
    reportBy: string | null;
    /**
     * A statutory reporting date (14 business days from the transaction date, Ministerial Decision
     * 197/2026 Art 6(5)). Nothing supplies one yet (no transaction date, no business-day
     * calendar), so this stays null and `overdue` stays false.
     */
    statutoryReportBy?: string | null;
  };
  now?: Date;
}): {
  delivery: DeliveryStatus;
  deliveryConfirmationUnavailable: boolean;
  reporting: ReportingStatus;
  reportingRequired: boolean;
  reportingObligationKnown: boolean;
  isDraft: boolean;
  /** The estimate, or null. Display it as an estimate, never as a deadline. */
  reportBy: string | null;
  /** True while reportBy is only the calendar-day estimate (always, until a statutory date exists). */
  reportByIsEstimate: boolean;
  /** Neutral fact: the estimate is behind us. Not an alert, not overdue, not a filter. */
  estimatePassed: boolean;
  /** Driven only by a statutory date; false while only an estimate exists. */
  overdue: boolean;
} {
  const now = args.now ?? new Date();
  const { doc, obligation } = args;
  const provider = doc?.provider ?? args.provider;
  const providerStatus = doc?.providerStatus?.trim().toLowerCase();
  const reporting = reportingFromEvidence(
    provider,
    obligation.required || !obligation.known,
    storedReportingEvidence(doc, provider)
  );
  const legacy = projectEInvoiceLegacyStatus(
    provider,
    providerStatus,
    args.legacyStatus,
    reporting
  );
  const storedDelivery = isDeliveryStatus(doc?.deliveryStatus) ? doc.deliveryStatus : null;
  const legacyClaimedDelivery = args.legacyStatus === "accepted" || args.legacyStatus === "cleared";
  const conflict = conflictingProviderReceipt(
    { einvoiceProvider: args.provider, einvoiceProviderMessageId: args.providerMessageId },
    doc
  );
  const projectedReceipt = conflict
    ? { status: "queued" as const, confirmationUnavailable: true }
    : storedDelivery === "delivered" || (!storedDelivery && legacyClaimedDelivery)
      ? projectRecipientDeliveryEvidence(
          provider,
          providerStatus,
          doc?.providerMessageId ?? args.providerMessageId
        )
      : null;
  const delivery = projectedReceipt?.status ?? storedDelivery ?? deliveryFromLegacy(legacy);
  const invoiceStatus = String(args.invoiceStatus ?? "").toLowerCase();
  const isDraft = invoiceStatus === "draft";
  const inactive = isDraft || invoiceStatus === "void" || invoiceStatus === "cancelled";
  const reportBy = obligation.required && !inactive ? obligation.reportBy : null;
  // Revisit reportBy and reportByIsEstimate when a statutory date is supplied.
  const statutoryReportBy =
    obligation.required && !inactive ? (obligation.statutoryReportBy ?? null) : null;
  const today = uaeToday(now);
  return {
    delivery,
    deliveryConfirmationUnavailable: projectedReceipt?.confirmationUnavailable ?? false,
    reporting,
    reportingRequired: obligation.required,
    reportingObligationKnown: obligation.known,
    isDraft,
    reportBy,
    reportByIsEstimate: reportBy !== null,
    estimatePassed: !!reportBy && reporting === "pending" && reportBy < today,
    overdue: !!statutoryReportBy && reporting === "pending" && statutoryReportBy < today,
  };
}

/** The legacy single status for a pair of tracks. */
export function legacyFromTracks(
  delivery: DeliveryStatus,
  reporting: ReportingStatus
): EInvoiceStatus {
  switch (delivery) {
    case "not_applicable":
    case "draft":
      return "not_generated";
    case "validated":
      return "generated";
    case "queued":
    case "sending":
      return "submitted";
    case "delivered":
      return reporting === "reported" ? "cleared" : "accepted";
    case "delivery_failed":
      return "failed";
    case "rejected":
      return "rejected";
    case "needs_link":
      // Possibly held by the ASP: in flight for legacy readers (not retried, not resubmitted).
      return "submitted";
  }
}

/** A-Cube reports recipient receipt before the recipient's final MLS decision. */
export function legacyFromProviderTracks(
  provider: string,
  providerStatus: string | null | undefined,
  delivery: DeliveryStatus,
  reporting: ReportingStatus
): EInvoiceStatus {
  if (delivery === "delivered") {
    return projectEInvoiceLegacyStatus(
      provider,
      providerStatus,
      legacyFromTracks(delivery, reporting),
      reporting
    );
  }
  return legacyFromTracks(delivery, reporting);
}

/**
 * A-Cube's lifecycle treats Peppol handover and provider-managed retries as in flight.
 * `delivered` identifies recipient receipt. The subsequent `accepted` or `rejected` is the MLS.
 * https://docs.acubeapi.com/documentation/gov-ae/documents/lifecycle
 */
export function mapAcubeDeliveryStatus(raw: unknown): DeliveryStatus {
  return knownAcubeDeliveryStatus(raw) ?? "delivery_failed";
}

function knownAcubeDeliveryStatus(raw: unknown): DeliveryStatus | null {
  const s = String(raw ?? "")
    .trim()
    .toLowerCase();
  switch (s) {
    case "new":
    case "valid":
    case "sending_queued":
      return "queued";
    case "sending_started":
    case "processed":
    case "sending_failed":
    case "delivery_failed":
      return "sending";
    case "delivered":
    case "accepted":
      return "delivered";
    case "rejected":
    case "withdrawn":
      return "rejected";
    case "sending_error":
    case "delivery_error":
    case "action_required":
      return "delivery_failed";
    default:
      return null;
  }
}

/** Older successful A-Cube snapshots need the provider's actual delivery status to be conclusive. */
export function projectAcubeDeliveryEvidence(raw: string | null | undefined): {
  status: DeliveryStatus;
  confirmationUnavailable: boolean;
} {
  const status = knownAcubeDeliveryStatus(raw);
  return status
    ? { status, confirmationUnavailable: false }
    : { status: "queued", confirmationUnavailable: true };
}

/** A legacy or persisted success is a projection, not a receipt from the recipient. */
export function projectRecipientDeliveryEvidence(
  provider: string | null | undefined,
  rawStatus: string | null | undefined,
  reference: string | null | undefined
): { status: DeliveryStatus; confirmationUnavailable: boolean } {
  const acube = provider === "acube" ? projectAcubeDeliveryEvidence(rawStatus) : null;
  if (acube && acube.status !== "delivered") return acube;
  return reference && providerRecipientAcknowledgement(provider, rawStatus)
    ? { status: "delivered", confirmationUnavailable: false }
    : { status: "queued", confirmationUnavailable: true };
}

/** Stable error code for a provider delivery status that is a failure, else null. */
export function acubeStatusErrorCode(raw: unknown): string | null {
  const s = String(raw ?? "").toLowerCase();
  if (s === "sending_error" || s === "sending_failed") return "ACUBE_SENDING_FAILED";
  if (s === "delivery_error" || s === "delivery_failed") return "ACUBE_DELIVERY_FAILED";
  if (s === "action_required") return "ACUBE_ACTION_REQUIRED";
  if (s === "rejected") return "ACUBE_REJECTED";
  if (s === "withdrawn") return "ACUBE_WITHDRAWN";
  if (mapAcubeDeliveryStatus(s) === "delivery_failed") return "ACUBE_UNKNOWN_STATUS";
  return null;
}

/**
 * Apply the mandate to the transaction. Legacy documents can identify the buyer by TRN or endpoint.
 *
 * `intraGroup`: Ministerial Decision 197/2026 Art 2 is understood to exclude a supply between
 * members of the same registered VAT group from the e-invoicing system. This seam removes only the
 * reporting obligation and leaves delivery unchanged. The legal scope and wording are to be
 * confirmed against the decision text. It is fail closed: only
 * `sameGroup === true && verified === true` removes the obligation. Absent, null, unverified or
 * malformed evidence leaves the obligation as it would be without it. The result is frozen onto
 * the document at issue, so group membership must be decided as at the supply date, before the
 * freeze. The evidence is captured in `einvoice_tax_group_memberships` and resolved, dated, by
 * `./tax-group.ts`; the reporting callers pass it.
 */
export function reportingRequired(args: {
  buyerType?: "consumer" | "business" | "government" | null;
  customerTrn?: string | null;
  hasBuyerEndpoint?: boolean;
  companyScope?: string | null;
  mandateApplies?: boolean;
  intraGroup?: { sameGroup: boolean; verified: boolean } | null;
}): boolean {
  if (args.mandateApplies === false || args.companyScope === "none") return false;
  if (args.intraGroup?.sameGroup === true && args.intraGroup.verified === true) return false;
  if (args.buyerType === "consumer") return false;
  if (args.buyerType === "business") return args.companyScope !== "b2g";
  if (args.buyerType === "government") return args.companyScope !== "b2b";
  return !!args.hasBuyerEndpoint || isFifteenDigitTrn(args.customerTrn);
}

/**
 * Estimate window in CALENDAR days after the earlier of the supply date and the invoice date. This is not the statutory rule:
 * Ministerial Decision 197/2026 Art 6(5) allows 14 BUSINESS days from the transaction date, and we
 * hold neither the transaction date nor a business-day calendar. Default 14 unless
 * EINVOICE_REPORT_WINDOW_DAYS asks for fewer days: the setting may only SHORTEN the estimate, so any
 * value above 14 falls back to 14. Used only for the estimate, never for `overdue`.
 */
export function reportWindowDays(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number(env.EINVOICE_REPORT_WINDOW_DAYS);
  return Number.isInteger(n) && n > 0 && n <= 14 ? n : 14;
}

/** The earlier of the supply date and the issue date (YYYY-MM-DD); a missing supply date uses the issue date. */
export function reportingTransactionDay(
  issueDate: Date | string | null | undefined,
  supplyDate?: Date | string | null
): string {
  const issueDay = calendarDateKey(issueDate);
  const supplyDay = supplyDate ? calendarDateKey(supplyDate) : "";
  return Number.isFinite(Date.parse(supplyDay)) &&
    (!Number.isFinite(Date.parse(issueDay)) || supplyDay < issueDay)
    ? supplyDay
    : issueDay;
}

/**
 * An ESTIMATE of the reporting date (calendar days from the earlier of the supply date and the
 * issue date; a missing supply date uses the issue date), not a statutory deadline.
 */
export function estimateReportByDate(
  issueDate: Date | string | null | undefined,
  days: number = reportWindowDays(),
  supplyDate?: Date | string | null
): string | null {
  const day = reportingTransactionDay(issueDate, supplyDate);
  const start = Date.parse(day);
  if (!Number.isFinite(start)) return null;
  const out = new Date(start + days * 86_400_000);
  return out.toISOString().slice(0, 10);
}

/** Error codes the UI localises (client/src/locales/{en,ar}/einvoicing.json "einvoicing.err.*"). */
export const EINVOICE_ERROR_CODES = [
  "EINVOICE_PROVIDER_NOT_CONFIGURED",
  "EINVOICE_LEGAL_ENTITY_NOT_ACTIVE",
  "EINVOICE_LEGAL_ENTITY_DELINKED",
  "EINVOICE_SUPPLIER_ENDPOINT_MISMATCH",
  // X6a: provider-neutral fallbacks when a provider gives no code of its own.
  "EINVOICE_VALIDATION",
  "EINVOICE_DELIVERY_FAILED",
  "EINVOICE_NEEDS_LINK",
  "ACUBE_VALIDATION",
  "ACUBE_BAD_REQUEST",
  "ACUBE_LEGAL_ENTITY_NOT_FOUND",
  "ACUBE_AUTH_FAILED",
  "ACUBE_UNAVAILABLE",
  "ACUBE_RATE_LIMITED",
  "ACUBE_SENDING_FAILED",
  "ACUBE_DELIVERY_FAILED",
  "ACUBE_ACTION_REQUIRED",
  "ACUBE_REJECTED",
  "ACUBE_WITHDRAWN",
  "ACUBE_UNKNOWN_STATUS",
  "ACUBE_NO_DOCUMENT_ID",
  "TRANSPORT_ERROR",
  "PROVIDER_AUTH",
  "PROVIDER_ENDPOINT",
  "PROVIDER_THROTTLED",
  "PROVIDER_CONFLICT",
  "PROVIDER_DOCUMENT_NOT_FOUND",
  "EINVOICE_PROVIDER_DOC_MISSING",
  "EINVOICE_RELEASED_FOR_RESEND",
  "EINVOICE_REPORT_FAILED",
  "EINVOICE_NEW_DOCUMENT_REQUIRED",
] as const;
export type EInvoiceErrorCode = (typeof EINVOICE_ERROR_CODES)[number];

/** Outcomes after which the same document number can never be sent again. A-Cube has none. */
export const NEW_DOCUMENT_REQUIRED_CODES: ReadonlySet<string> = new Set<string>();

/**
 * Final-invalid outcomes of a provider no longer in the build (legacy rows, e.g.
 * COMPLYANCE_FINAL_INVALID) used the document number up: it needs a credit note and a new invoice.
 */
const LEGACY_FINAL_INVALID = /_FINAL_INVALID$/;

export function requiresNewDocument(
  doc: { provider?: string | null; lastErrorCode?: string | null } | null | undefined
): boolean {
  const code = doc?.lastErrorCode ?? "";
  return (
    NEW_DOCUMENT_REQUIRED_CODES.has(code) ||
    (isUnregisteredProvider(doc?.provider) && LEGACY_FINAL_INVALID.test(code))
  );
}
