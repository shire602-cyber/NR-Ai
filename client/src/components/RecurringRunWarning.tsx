import { AlertTriangle } from "lucide-react";
import { useTranslation } from "@/lib/i18n";

/** Last-run statuses that mean the template billed as intended (the scheduler's success set). */
const OK_STATUSES = new Set([
  "generated",
  "issued",
  "sent",
  "catch_up_draft",
  "catch_up_drafts",
  "ended",
]);
const KNOWN_FAILURES = new Set([
  "invalid",
  "period_locked",
  "invoice_limit",
  "no_exchange_rate",
  "issue_failed",
  "issued_not_sent",
]);

/**
 * T-1080: a template whose last run did not bill (or did not email) says so on its row, in words,
 * never as a raw status code. The scheduler's own message is English, so the Arabic screen shows
 * the text for the status instead.
 */
export function RecurringRunWarning({
  status,
  message,
}: {
  status?: string | null;
  message?: string | null;
}) {
  const { t, locale } = useTranslation();
  if (!status || OK_STATUSES.has(status)) return null;
  const known = KNOWN_FAILURES.has(status);
  const byStatus = t[`invoices.recurring.runWarn.${known ? status : "other"}`];
  const text = locale === "ar" || !message ? byStatus : message;
  return (
    <p
      className="mt-1 flex items-start gap-1.5 text-caption font-normal text-warning"
      data-testid="recurring-run-warning"
    >
      <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" aria-hidden />
      <span>
        <span className="font-medium">{t["invoices.recurring.runWarn.label"]}</span> {text}
      </span>
    </p>
  );
}
