/**
 * E1: e-invoice cell for the invoice list (single compact indicator; opens the status sheet) and
 * the "E-invoice" origin tag for bills that arrived as structured e-invoices. The list passes
 * each row's evidence from its page query.
 */
import { useState } from "react";
import { FileCode } from "lucide-react";
import { StatusBadge, type StatusTone } from "@/components/ui/status-badge";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { qualifyEInvoiceOutcome } from "@/lib/einvoice-outcome";
import { formatDate } from "@/lib/format-date";
import {
  DELIVERY_TONE,
  REPORTING_TONE,
  deliveryFromLegacyStatus,
  deliveryOutcomeLabel,
  holdParts,
  recipientAcknowledgement,
  reportByMessageKey,
  reportingLabelKey,
  reportingObligationUnknown,
  reportingOutcomeConfirmed,
  trackOutcomeLabel,
  type DeliveryStatus,
  type EInvoiceListEvidence,
  type ReportingStatus,
} from "./einvoice-meta";
import { EInvoiceSheet } from "./EInvoiceSheet";
import "./einvoice-theme.css";

export function EInvoiceListCell({
  invoice,
  evidence,
  onEdit,
}: {
  invoice: { id: string; number?: string | null; einvoiceStatus?: string | null };
  evidence?: EInvoiceListEvidence;
  onEdit?: () => void;
}) {
  const { t, locale } = useTranslation();
  const [open, setOpen] = useState(false);
  const { pill, doc } = evidence ?? {};
  if (pill?.delivery === "not_applicable" || doc?.deliveryStatus === "not_applicable") {
    return (
      <StatusBadge tone="neutral" data-testid={`einvoice-cell-${invoice.id}`}>
        {t["einvoicing.reporting_not_required"]}
      </StatusBadge>
    );
  }
  const showPills = !!pill?.reportingRequired;
  if (!doc && !invoice.einvoiceStatus && !showPills) return null;
  const storedStatus = doc?.status ?? invoice.einvoiceStatus;
  const projectedDelivery = pill?.delivery ?? doc?.deliveryStatus;
  const storedDelivery: DeliveryStatus =
    projectedDelivery ?? deliveryFromLegacyStatus(storedStatus);
  const queuedForSubmission = storedStatus === "queued";
  const providerAcknowledgement = recipientAcknowledgement(doc?.provider, doc?.providerStatus);
  const deliveryConfirmationUnavailable =
    pill?.deliveryConfirmationUnavailable ||
    doc?.deliveryConfirmationUnavailable ||
    (!projectedDelivery && (storedStatus === "accepted" || storedStatus === "cleared")) ||
    (storedDelivery === "delivered" && (!providerAcknowledgement || !doc?.providerMessageId));
  const delivery = deliveryConfirmationUnavailable ? "queued" : storedDelivery;
  const acknowledgement = delivery === "delivered" ? providerAcknowledgement : null;
  const storedReporting: ReportingStatus =
    pill?.reporting ?? (doc?.reportingStatus as ReportingStatus | null) ?? "pending";
  const confirmationUnavailable =
    doc?.provider === "acube" &&
    !!doc.providerMessageId &&
    (storedReporting === "pending" || storedReporting === "reported");
  const reporting = confirmationUnavailable ? "pending" : storedReporting;
  const obligationKnown = pill?.reportingObligationKnown ?? doc?.reportingObligationKnown ?? false;
  const deadline = reporting === "pending" ? pill?.reportBy : null;

  const deliveryText =
    delivery === "validated"
      ? t["einvoicing.delivery_validated_short"]
      : deliveryOutcomeLabel(t, delivery, {
          queuedForSubmission,
          acknowledgement,
          confirmationUnavailable: deliveryConfirmationUnavailable,
          environment: doc?.environment,
        });
  const deliveryTone: StatusTone = deliveryConfirmationUnavailable
    ? "neutral"
    : acknowledgement === "received"
      ? "info"
      : DELIVERY_TONE[delivery];
  const sentInSandbox =
    doc?.environment === "sandbox" && delivery !== "draft" && delivery !== "validated";
  const reportingText =
    showPills && pill && deadline
      ? sentInSandbox
        ? qualifyEInvoiceOutcome(
            formatMessage(t[reportByMessageKey(pill, true)], {
              date: formatDate(deadline, locale),
            }),
            doc?.environment,
            t["einvoicing.sandbox"],
            t["einvoicing.environmentUnknown"]
          )
        : formatMessage(t[reportByMessageKey(pill, true)], {
            date: formatDate(deadline, locale),
          })
      : trackOutcomeLabel(
          t,
          reportingLabelKey(reporting, confirmationUnavailable, obligationKnown),
          reportingOutcomeConfirmed(reporting, confirmationUnavailable) || sentInSandbox,
          doc?.environment
        );
  const reportingUnknown = reportingObligationUnknown(reporting, obligationKnown);
  const reportingTone: StatusTone =
    showPills && pill?.overdue && deadline
      ? "danger"
      : deadline
        ? REPORTING_TONE[reporting]
        : confirmationUnavailable || reportingUnknown
          ? "neutral"
          : REPORTING_TONE[reporting];

  // Names the FTA track ("FTA: pending") when the indicator shows a reporting state.
  const ftaTrackText =
    reportingUnknown || confirmationUnavailable
      ? reportingText
      : trackOutcomeLabel(
          t,
          `einvoicing.ftaChip_${reporting}`,
          reportingOutcomeConfirmed(reporting, false) || sentInSandbox,
          doc?.environment
        );

  let indicatorLabel = deliveryText;
  let indicatorTone: StatusTone = deliveryTone;
  // A failed FTA report must stay visible when a delivery outcome owns the primary badge.
  let secondaryLabel: string | null = null;
  if (delivery === "rejected" || delivery === "delivery_failed") {
    indicatorLabel = deliveryText;
    indicatorTone = "danger";
    if (reporting === "report_failed") secondaryLabel = reportingText;
  } else if (reporting === "report_failed") {
    indicatorLabel = ftaTrackText;
    indicatorTone = "danger";
  } else if (showPills && pill?.overdue && deadline) {
    indicatorLabel = reportingText;
    indicatorTone = "danger";
  } else if (delivery === "needs_link") {
    indicatorLabel = deliveryText;
    indicatorTone = "warning";
  } else if (showPills && pill && deadline) {
    indicatorLabel = reportingText;
    indicatorTone = reportingTone;
  } else if (reportingUnknown || (delivery === "delivered" && confirmationUnavailable)) {
    // An unknown obligation or unconfirmed report stays visible, not only in the title.
    indicatorLabel = reportingText;
    indicatorTone = reportingTone;
  } else if (showPills && reporting === "pending") {
    // Required report still pending with no deadline: never fall through to a green delivery label.
    indicatorLabel = ftaTrackText;
    indicatorTone = "warning";
  } else if (delivery === "delivered" && reporting === "reported" && showPills) {
    indicatorLabel = ftaTrackText;
    indicatorTone = reportingTone;
  }

  // T-1103: a note waiting for its invoice shows "Held" with the reason on hover.
  if (pill?.hold) {
    indicatorLabel = t["einvoicing.held"];
    indicatorTone = "warning";
  }
  const summaryTitle = [
    pill?.hold
      ? `${holdParts(t, pill.hold).before} ${pill.hold.invoiceNumber} ${holdParts(t, pill.hold).after}`
      : null,
    `${t["einvoicing.trackDelivery"]}: ${deliveryText} · ${t["einvoicing.trackReporting"]}: ${reportingText}`,
    deadline && (deliveryConfirmationUnavailable || confirmationUnavailable)
      ? t["einvoicing.reportingUnconfirmed"]
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <>
      <button
        type="button"
        onClick={() => setOpen(true)}
        title={summaryTitle}
        className="ms-1.5 inline-flex min-w-0 max-w-full items-center rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-ring"
        data-testid={`einvoice-cell-${invoice.id}`}
      >
        <span className="sr-only">{t["einvoicing.statusAction"]}: </span>
        <span className="inline-flex min-w-0 max-w-full flex-wrap items-center gap-1">
          <StatusBadge
            className="einvoice-status-badge gap-1"
            tone={indicatorTone}
            data-testid={`einvoice-indicator-${invoice.id}`}
          >
            <FileCode aria-hidden className="h-3 w-3 shrink-0" />
            <span>{indicatorLabel}</span>
          </StatusBadge>
          {secondaryLabel && (
            <StatusBadge
              className="einvoice-status-badge"
              tone="danger"
              data-testid={`einvoice-indicator-reporting-${invoice.id}`}
            >
              {secondaryLabel}
            </StatusBadge>
          )}
        </span>
      </button>
      {open && (
        <EInvoiceSheet
          invoiceId={invoice.id}
          invoiceNumber={invoice.number}
          open={open}
          onOpenChange={setOpen}
          onEdit={
            onEdit
              ? () => {
                  setOpen(false);
                  onEdit();
                }
              : undefined
          }
        />
      )}
    </>
  );
}

/** "E-invoice" tag on a bill created from a received structured e-invoice. */
export function EInvoiceOriginTag({ origin }: { origin?: string | null }) {
  const { t } = useTranslation();
  if (origin !== "einvoice") return null;
  return (
    <StatusBadge tone="info" className="ms-2 gap-1" data-testid="bill-einvoice-tag">
      <FileCode aria-hidden className="h-3 w-3" />
      {t["einvoicing.originTag"]}
    </StatusBadge>
  );
}
