// Notice shown when the Ledger tab is built from a capped journal response.
import { T } from "@/components/layout/T";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { JOURNAL_REPORT_ENTRY_CAP } from "./model/journalPage";

export function LedgerCapNotice({
  capped,
  compact = false,
  testId = "ledger-cap-notice",
}: {
  capped: boolean;
  /** Short form shown under a KPI figure. */
  compact?: boolean;
  testId?: string;
}) {
  const { t } = useTranslation();
  if (!capped) return null;
  if (compact) {
    return (
      <p data-testid={testId} className="mt-1 text-xs text-warning-subtle-foreground">
        {formatMessage(t["reportCenter.ledgerCap.kpi"], { count: JOURNAL_REPORT_ENTRY_CAP })}
      </p>
    );
  }
  return (
    <p
      role="status"
      data-testid={testId}
      className="rounded-md bg-warning-subtle p-3 text-small text-warning-subtle-foreground"
    >
      {formatMessage(t["reportCenter.ledgerCap.notice"], { count: JOURNAL_REPORT_ENTRY_CAP })}{" "}
      <T k="reportCenter.ledgerCap.export" />
    </p>
  );
}
