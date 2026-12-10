/**
 * E1: shapes and status vocabulary for the e-invoice UI (mirrors
 * server/services/einvoice/status-view.ts and tracks.ts). Labels are locale keys in the
 * "einvoicing" namespace; tones follow the CTO colour semantics (green done, blue with the
 * provider, amber needs action, red failed, neutral not started / not applicable).
 */
import { qualifyEInvoiceOutcome } from "@/lib/einvoice-outcome";
import type { StatusTone } from "@/components/ui/status-badge";
import { einvoiceIssueTextKey } from "@/lib/einvoice-issues";

export type DeliveryStatus =
  | "not_applicable"
  | "draft"
  | "validated"
  | "queued"
  | "sending"
  | "delivered"
  | "delivery_failed"
  | "rejected"
  /** X6a: the provider may hold it after a lost response; a person links it (never resent). */
  | "needs_link";
export type ReportingStatus = "not_required" | "pending" | "reported" | "report_failed";
export type RecipientAcknowledgement = "received" | "accepted" | null;
export type ChecklistState =
  | "done"
  | "in_progress"
  | "failed"
  | "blocked"
  | "not_applicable"
  | "todo";
export type TransmissionBlock =
  | "no_provider"
  | "test_provider"
  | "provider_selection_changed"
  | "legal_entity_not_active"
  | "legal_entity_delinked"
  | null;

export interface EInvoiceIssue {
  field: string;
  message: string;
  /** Stable server code (e.g. EINVOICE_BUYER_ENDPOINT_MISSING) with its own localised fix text. */
  code?: string;
}

/** Issue codes the UI explains in the user's language instead of the English validator text. */
const ISSUE_TEXT_KEYS: Record<string, string> = {
  EINVOICE_BUYER_ENDPOINT_MISSING: "einvoicing.issue_buyerEndpointMissing",
  EINVOICE_BUYER_ADDRESS_MISSING: "einvoicing.issue_buyerAddressMissing",
};

export function issueTextKey(code: string | undefined): string | null {
  return code ? (ISSUE_TEXT_KEYS[code] ?? einvoiceIssueTextKey(code)) : null;
}

export interface EInvoiceEvent {
  id: string;
  track: "validation" | "delivery" | "reporting";
  from: string | null;
  to: string;
  recipientAcknowledgement: RecipientAcknowledgement;
  confirmationUnavailable?: boolean;
  code: string | null;
  message: string | null;
  source: "user" | "webhook" | "poll" | "job" | "system";
  environment?: string | null;
  provider: string | null;
  providerStatus: string | null;
  at: string | null;
}

export interface EInvoiceEnvironmentVerification {
  provider: "acube";
  environments: ("sandbox" | "production")[];
  reference: "stored" | "search" | "manual" | "refusal";
}

/** T-1103: a credit or debit note held until the invoice it refers to reaches the network. */
export interface EInvoiceHold {
  code:
    | "EINVOICE_PRECEDING_PENDING"
    | "EINVOICE_PRECEDING_NOT_SENT"
    | "EINVOICE_PRECEDING_REJECTED"
    | "EINVOICE_PRECEDING_VOID"
    | "EINVOICE_PRECEDING_NEEDS_REVIEW"
    | "EINVOICE_PRECEDING_RETRYING";
  invoiceId: string;
  invoiceNumber: string;
  queued?: boolean;
}

/** Codes after which the held note goes out by itself (a person fixes the invoice, or it arrives). */
const HOLD_SENDS_ITSELF = new Set([
  "EINVOICE_PRECEDING_PENDING",
  "EINVOICE_PRECEDING_NOT_SENT",
  "EINVOICE_PRECEDING_REJECTED",
  "EINVOICE_PRECEDING_RETRYING",
]);

/** The three parts of the held sentence; the invoice number sits between `before` and `after`. */
export function holdParts(t: Record<string, string>, hold: EInvoiceHold) {
  return {
    before: t[`einvoicing.hold_${hold.code}_before`],
    after:
      t[`einvoicing.hold_${hold.code}_after`] +
      (hold.queued && HOLD_SENDS_ITSELF.has(hold.code)
        ? ` ${t["einvoicing.holdSendsItself"]}`
        : ""),
  };
}

export interface EInvoiceStatusView {
  hold?: EInvoiceHold | null;
  applicable?: boolean;
  status: string;
  submissionState?:
    | "draft"
    | "queued"
    | "sent"
    | "accepted"
    | "rejected"
    | "failed"
    | "needs_reconciliation";
  detail: string | null;
  contactId: string | null;
  /** The saved free-trade-zone / disclosed-agent flags (null when none are set). */
  transaction?: {
    freeTradeZone?: true;
    beneficiaryId?: string;
    disclosedAgent?: true;
    principalId?: string;
  } | null;
  /** True while the flags may still change (before generated is passed). */
  transactionEditable?: boolean;
  cashSaleBuyer?: { buyerType: "consumer" | "business" | "government" | null } | null;
  tracks: {
    delivery: { status: DeliveryStatus; at: string | null; confirmationUnavailable?: boolean };
    reporting: {
      status: ReportingStatus;
      at: string | null;
      required: boolean;
      obligationKnown?: boolean;
      confirmationUnavailable?: boolean;
      mandateApplies?: boolean;
      reportBy: string | null;
      /** T-197a: the report-by date is an estimate, not a statutory deadline. */
      reportByIsEstimate?: boolean;
      /** Calendar days the estimate counts (1..14); the client falls back to 14. */
      reportWindowDays?: number;
      /** T-197a: the estimate has passed (neutral; only `overdue` means a statutory miss). */
      estimatePassed?: boolean;
      overdue: boolean;
    };
  };
  transmission: {
    provider: string | null;
    /** E2: the provider's brand name ("A-Cube"). */
    providerDisplayName?: string | null;
    /** T-746: the link / release exits apply to this document's provider. */
    operatorRecoveryAvailable?: boolean;
    environment: string | null;
    /** T-1088: the provider's environment when the document pins none (copy only). */
    providerEnvironment?: string | null;
    connected: boolean;
    block: TransmissionBlock;
    providerDocumentId: string | null;
    legalEntityStatus: string | null;
    recipientAcknowledgement: RecipientAcknowledgement;
    canSubmit: boolean;
    canRefresh: boolean;
    correctionRevisionUnverified?: boolean;
    environmentVerification?: EInvoiceEnvironmentVerification | null;
  };
  issues: EInvoiceIssue[];
  /** T-717: the official placeholder address the buyer is sent with (no TRN, no endpoint). */
  buyerEndpointDefaulted?: "export" | "domestic" | null;
  rejection: {
    environment?: "sandbox" | "production" | null;
    creditNoteRequired?: boolean;
    code: string | null;
    message: string | null;
    reasons: Array<{ code?: string; message?: string; field?: string | null }>;
    retryScheduledAt: string | null;
    resubmittable: boolean;
    providerHoldsDocument?: boolean;
    providerDisplayName?: string | null;
    /** The original document number cannot be reused. */
    newDocumentRequired?: boolean;
  } | null;
  checklist: Array<{
    key: "posted" | "validated" | "sent" | "reported";
    state: ChecklistState;
    at: string | null;
    code: string | null;
  }>;
  events: EInvoiceEvent[];
}

/** Row of GET /api/companies/:id/einvoicing/documents (list badges). */
export interface EInvoiceDocumentRow {
  invoiceId: string;
  status: string;
  provider: string | null;
  providerStatus: string | null;
  environment?: "sandbox" | "production" | null;
  providerMessageId: string | null;
  deliveryStatus: DeliveryStatus | null;
  deliveryConfirmationUnavailable?: boolean;
  reportingStatus: ReportingStatus | null;
  reportingObligationKnown?: boolean;
  reportBy: string | null;
}

/** Row of GET /api/companies/:id/einvoicing/compliance (invoice-list pills, X6d). */
export interface EInvoiceCompliancePill {
  invoiceId: string;
  reportBy: string | null;
  reportByIsEstimate?: boolean;
  estimatePassed?: boolean;
  overdue: boolean;
  reportingRequired: boolean;
  reportingObligationKnown?: boolean;
  delivery: DeliveryStatus;
  deliveryConfirmationUnavailable?: boolean;
  reporting: ReportingStatus;
  hold?: EInvoiceHold | null;
}

export interface EInvoiceListEvidence {
  pill?: EInvoiceCompliancePill;
  doc?: EInvoiceDocumentRow;
}

/** GET /api/companies/:id/einvoicing/readiness (X6d). */
export interface EInvoiceReadiness {
  mandate: {
    scope: string | null;
    band: string | null;
    goLiveDate: string | null;
    appointAspBy: string | null;
    daysToGoLive: number | null;
    mandatory: boolean;
    source: "override" | "band" | "unset";
  };
  transmission: {
    enabled: boolean;
    provider: string | null;
    environment: string | null;
    reason: "no_provider" | "test_provider" | "legal_entity_not_active" | null;
  };
  /** A1: live-activation onboarding state with the one next step (never blank, never an error). */
  activation?: {
    state:
      | "no_provider"
      | "not_connected"
      | "reserved"
      | "pending"
      | "active"
      | "inactive"
      | "unknown";
    nextStep:
      | "connect_provider"
      | "complete_emaratax"
      | "wait_for_provider"
      | "relink_provider"
      | "contact_support"
      | null;
    fixHref: string;
  };
  items: Array<{
    key:
      | "scope"
      | "supplier_identity"
      | "customer_details"
      | "buyer_endpoint"
      | "product_codes"
      | "provider";
    status: "done" | "todo";
    count: number;
    total: number;
    samples: string[];
    rules: string[];
    fixHref: string;
  }>;
  done: number;
  total: number;
}

export const DELIVERY_TONE: Record<DeliveryStatus, StatusTone> = {
  not_applicable: "neutral",
  draft: "neutral",
  validated: "neutral",
  queued: "info",
  sending: "info",
  delivered: "success",
  delivery_failed: "danger",
  rejected: "danger",
  needs_link: "warning",
};

export const REPORTING_TONE: Record<ReportingStatus, StatusTone> = {
  not_required: "neutral",
  pending: "warning",
  reported: "success",
  report_failed: "danger",
};

export const deliveryLabelKey = (
  status: DeliveryStatus,
  queuedForSubmission = false,
  acknowledgement: RecipientAcknowledgement = null
) =>
  acknowledgement === "accepted"
    ? "einvoicing.recipientAccepted"
    : acknowledgement === "received"
      ? "einvoicing.recipientReceived"
      : queuedForSubmission
        ? "einvoicing.submissionQueued"
        : `einvoicing.delivery_${status}`;

export function deliveryOutcomeLabel(
  t: Record<string, string>,
  status: DeliveryStatus,
  options: {
    queuedForSubmission?: boolean;
    acknowledgement?: RecipientAcknowledgement;
    confirmationUnavailable?: boolean;
    environment?: string | null;
  }
) {
  const sentInSandbox =
    options.environment === "sandbox" &&
    status !== "not_applicable" &&
    status !== "draft" &&
    status !== "validated";
  if (options.confirmationUnavailable) {
    return trackOutcomeLabel(
      t,
      "einvoicing.deliveryUnconfirmed",
      sentInSandbox,
      options.environment
    );
  }
  return trackOutcomeLabel(
    t,
    deliveryLabelKey(status, options.queuedForSubmission, options.acknowledgement),
    status === "delivered" ||
      status === "rejected" ||
      status === "delivery_failed" ||
      sentInSandbox,
    options.environment
  );
}

export function recipientAcknowledgement(
  provider: string | null | undefined,
  status: string | null | undefined
): RecipientAcknowledgement {
  const rawStatus = status?.trim().toLowerCase();
  if (provider === "acube") {
    return rawStatus === "accepted" ? "accepted" : rawStatus === "delivered" ? "received" : null;
  }
  return null;
}
export const reportingObligationUnknown = (status: ReportingStatus, known?: boolean) =>
  known === false && status !== "reported" && status !== "report_failed";

export const reportingOutcomeConfirmed = (status: ReportingStatus, unavailable?: boolean) =>
  !unavailable && (status === "reported" || status === "report_failed");

export const reportingLabelKey = (
  status: ReportingStatus,
  confirmationUnavailable = false,
  obligationKnown?: boolean
) =>
  reportingObligationUnknown(status, obligationKnown)
    ? "einvoicing.reportingObligationUnknown"
    : confirmationUnavailable
      ? "einvoicing.reportingUnconfirmed"
      : `einvoicing.reporting_${status}`;

/**
 * T-197a/b: which message names the report-by date. Only `overdue` (a statutory date) is an
 * overdue state; an estimate is labelled as such, and a passed estimate is neutral.
 */
export function reportByMessageKey(
  r: { overdue?: boolean; reportByIsEstimate?: boolean; estimatePassed?: boolean },
  short = false
):
  | "einvoicing.reportBy"
  | "einvoicing.reportByPassed"
  | "launchProof.reportOverdueShort"
  | "einvoicing.reportByEstimated"
  | "einvoicing.reportByEstimatePassed" {
  if (r.overdue) return short ? "launchProof.reportOverdueShort" : "einvoicing.reportByPassed";
  if (r.estimatePassed) return "einvoicing.reportByEstimatePassed";
  if (r.reportByIsEstimate) return "einvoicing.reportByEstimated";
  return "einvoicing.reportBy";
}

export function trackOutcomeLabel(
  t: Record<string, string>,
  key: string,
  confirmed: boolean,
  environment?: string | null
) {
  return confirmed
    ? qualifyEInvoiceOutcome(
        t[key],
        environment,
        t["einvoicing.sandbox"],
        t["einvoicing.environmentUnknown"]
      )
    : t[key];
}

export function isReportingOnlyFailure(delivery: DeliveryStatus, reporting: ReportingStatus) {
  return reporting === "report_failed" && delivery !== "rejected" && delivery !== "delivery_failed";
}

export const checklistLabelKey = (k: string) => `einvoicing.check_${k}`;
export const checklistStateKey = (s: ChecklistState) => `einvoicing.checkState_${s}`;
export const blockKey = (b: Exclude<TransmissionBlock, null>) => `einvoicing.block_${b}`;
export const sourceKey = (s: string) => `einvoicing.source_${s}`;

const KNOWN_ERRORS = new Set([
  "EINVOICE_PROVIDER_NOT_CONFIGURED",
  "EINVOICE_RETRY_PROVIDER_CHANGED",
  "EINVOICE_PROVIDER_REMOVED",
  "EINVOICE_LEGAL_ENTITY_NOT_ACTIVE",
  "EINVOICE_LEGAL_ENTITY_DELINKED",
  "EINVOICE_SUPPLIER_ENDPOINT_MISMATCH",
  "EINVOICE_BUYER_ENDPOINT_MISMATCH",
  "EINVOICE_PAYMENT_CARD_TYPE_REQUIRED",
  "EINVOICE_VALIDATION_FAILED",
  "EINVOICE_CANCELLED",
  // X6a: provider-neutral fallbacks when a provider gives no code of its own.
  "EINVOICE_VALIDATION",
  "EINVOICE_DELIVERY_FAILED",
  "EINVOICE_NEEDS_LINK",
  "ACUBE_VALIDATION",
  "ACUBE_BAD_REQUEST",
  "ACUBE_LEGAL_ENTITY_NOT_FOUND",
  "ACUBE_AUTH_FAILED",
  "ACUBE_RATE_LIMITED",
  "ACUBE_UNAVAILABLE",
  "ACUBE_SENDING_FAILED",
  "ACUBE_DELIVERY_FAILED",
  "ACUBE_ACTION_REQUIRED",
  "ACUBE_REJECTED",
  "ACUBE_WITHDRAWN",
  "ACUBE_UNKNOWN_STATUS",
  "ACUBE_NO_DOCUMENT_ID",
  "ACUBE_DOCUMENT_ID_MISMATCH",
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
]);

/** Locale key for an error code, or null when the code has no localised text. */
export function errorKey(code: string | null | undefined): string | null {
  return code && KNOWN_ERRORS.has(code) ? `einvoicing.err_${code}` : null;
}

/** Delivery track for a document stored before the two-track columns existed. */
export function deliveryFromLegacyStatus(status: string | null | undefined): DeliveryStatus {
  switch (status) {
    case "generated":
      return "validated";
    case "queued":
    case "submitted":
    case "accepted":
    case "cleared":
      return "queued";
    case "rejected":
    case "cancelled":
      return "rejected";
    case "failed":
      return "delivery_failed";
    default:
      return "draft";
  }
}

/** The overall state the compact list cell shows. */
export function listTone(delivery: DeliveryStatus, reporting: ReportingStatus): StatusTone {
  if (delivery === "rejected" || delivery === "delivery_failed" || reporting === "report_failed") {
    return "danger";
  }
  return DELIVERY_TONE[delivery];
}

/** Map a validation issue's field ("company.addressCity") to a readable label key. */
export function fieldLabelKey(field: string): string | null {
  const known: Record<string, string> = {
    "company.trnVatNumber": "einvoicing.field_companyTrn",
    "company.addressCity": "einvoicing.field_companyCity",
    "company.addressStreet": "einvoicing.field_companyStreet",
    "company.emirate": "einvoicing.field_companyEmirate",
    "company.tradeLicenceNo": "einvoicing.field_companyTradeLicence",
    "company.name": "einvoicing.field_companyName",
    "company.einvoiceTin": "einvoicing.field_supplierTin",
    "company.einvoicePayeeIban": "einvoicing.field_payeeIban",
    "company.sellerIdCountry": "einvoicing.field_passportCountry",
    "customer.address": "einvoicing.field_customerAddress",
    "customer.legalIdCountry": "einvoicing.field_passportCountry",
    "invoice.customerName": "einvoicing.field_customerName",
    "invoice.customerTrn": "einvoicing.field_customerTrn",
    "customer.endpointId": "einvoicing.field_customerEndpoint",
    "invoice.currency": "einvoicing.field_currency",
    "invoice.exchangeRate": "einvoicing.field_exchangeRate",
    "invoice.date": "einvoicing.field_date",
    "invoice.supplyDate": "einvoicing.field_supplyDate",
    "invoice.dueDate": "einvoicing.field_dueDate",
    "invoice.number": "einvoicing.field_number",
    "invoice.originalInvoiceId": "einvoicing.field_originalInvoice",
    "invoice.subtotal": "einvoicing.field_totals",
    "invoice.total": "einvoicing.field_totals",
    "invoice.vatAmount": "einvoicing.field_totals",
    lines: "einvoicing.field_lines",
  };
  if (known[field]) return known[field];
  if (/^lines\[\d+\]/.test(field)) return "einvoicing.field_lines";
  if (field.startsWith("document.")) return "einvoicing.field_document";
  return null;
}

/** The first provider reason and fallback message. The header localizes known codes. */
export function rejectionSummary(rejection: EInvoiceStatusView["rejection"]): {
  message: string | null;
  field: string | null;
  rule: string | null;
  errorCode: string | null;
} | null {
  if (!rejection) return null;
  const first = rejection.reasons.find((r) => r.message || r.field || r.code);
  return {
    message: first?.message ?? rejection.message ?? null,
    field: first?.field ?? null,
    rule: first?.code ?? null,
    errorCode: rejection.code,
  };
}
