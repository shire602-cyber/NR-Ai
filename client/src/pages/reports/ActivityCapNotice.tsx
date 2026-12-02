// Notice shown when the audit trail is built from a capped activity-log response.
import { T } from "@/components/layout/T";
import { formatMessage, useTranslation } from "@/lib/i18n";
import { ACTIVITY_LOG_REPORT_CAP } from "./model/activityLogCap";

export function ActivityCapNotice({
  capped,
  testId = "audit-cap-notice",
}: {
  capped: boolean;
  testId?: string;
}) {
  const { t } = useTranslation();
  if (!capped) return null;
  return (
    <p
      role="status"
      data-testid={testId}
      className="rounded-md bg-warning-subtle p-3 text-small text-warning-subtle-foreground"
    >
      {formatMessage(t["reportCenter.activityCap.notice"], { count: ACTIVITY_LOG_REPORT_CAP })}{" "}
      <T k="reportCenter.activityCap.history" />
    </p>
  );
}
