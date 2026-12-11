import { AlertTriangle } from "lucide-react";

export interface HeldReviewIssue {
  code: string;
  severity?: "error" | "warning";
  message?: string;
}

// Catalog keys (pageLabels) for the review codes extraction and the autopilot can attach.
export const OCR_REVIEW_ISSUE_LABELS: Record<string, string> = {
  MISSING_CONFIDENCE: "pageLabels.receiptIssueMissingConfidence",
  CLASSIFIER_DISAGREEMENT: "pageLabels.receiptIssueClassifierDisagreement",
  MISSING_AMOUNT: "pageLabels.receiptIssueMissingAmount",
  AMOUNT_MISMATCH: "pageLabels.receiptIssueAmounts",
  DATE_FORMAT: "pageLabels.receiptIssueDate",
  DATE_FUTURE: "pageLabels.receiptIssueFutureDate",
  DATE_ANCIENT: "pageLabels.receiptIssueOldDate",
  DATE_MISSING: "pageLabels.receiptIssueMissingDate",
  CURRENCY_INVALID: "pageLabels.receiptIssueCurrency",
  TRN_INVALID: "pageLabels.receiptIssueTrn",
  VAT_RATE_UNUSUAL: "pageLabels.receiptIssueVat",
  VAT_DERIVED: "pageLabels.receiptIssueVatDerived",
  VAT_NO_TRN: "pageLabels.receiptIssueVatNoTrn",
};

const GENERAL_KEY = "pageLabels.receiptIssueGeneral";

/** The reader-language reasons for the saved issues, deduplicated. Unknown codes show the stored English message in English and the general note in Arabic. */
export function heldReasonTexts(
  issues: readonly HeldReviewIssue[] | null | undefined,
  locale: string,
  t: Record<string, string>
): string[] {
  const texts = (issues ?? []).map((issue) => {
    const key = OCR_REVIEW_ISSUE_LABELS[issue.code];
    if (key && t[key]) return t[key];
    return locale === "ar" ? t[GENERAL_KEY] : issue.message || t[GENERAL_KEY];
  });
  return Array.from(new Set(texts));
}

/** Why a receipt was held for review. Saved with the receipt, so it stays after the reviewer edits or posts it. */
export function ReceiptHeldReasons({
  receiptId,
  issues,
  locale,
  t,
}: {
  receiptId: string;
  issues: readonly HeldReviewIssue[] | null | undefined;
  locale: string;
  t: Record<string, string>;
}) {
  const reasons = heldReasonTexts(issues, locale, t);
  if (reasons.length === 0) return null;
  return (
    <div
      className="mt-1 flex items-start gap-1.5 text-caption text-warning-foreground"
      data-testid={`receipt-held-reasons-${receiptId}`}
    >
      <AlertTriangle className="mt-0.5 h-3 w-3 shrink-0" aria-hidden />
      <div className="min-w-0">
        <p className="font-medium">{t["screens.receiptHeldReasonsTitle"]}</p>
        <ul className="list-disc ps-4">
          {reasons.map((reason) => (
            <li key={reason}>{reason}</li>
          ))}
        </ul>
      </div>
    </div>
  );
}
