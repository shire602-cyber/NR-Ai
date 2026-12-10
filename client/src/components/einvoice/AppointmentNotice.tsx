/**
 * T-1088: the neutral notice that replaces the EmaraTax appointment steps when the connection is
 * sandbox (test mode) or its environment is unknown. Renders nothing for production.
 */
import { bidiIsolate } from "@/lib/customer-link";
import { formatMessage, useTranslation } from "@/lib/i18n";
import type { AppointmentMode } from "./appointment-environment";

const NOTICE_NAMESPACES = ["einvoicing"];

export function AppointmentNotice({
  mode,
  partner,
  testId,
}: {
  mode: AppointmentMode;
  partner: string;
  testId: string;
}) {
  const { t } = useTranslation(NOTICE_NAMESPACES);
  if (mode === "production") return null;
  const text =
    mode === "sandbox"
      ? formatMessage(t["einvoicing.appoint.testModeNotice"], {
          // One Latin chunk, isolated so the Arabic sentence keeps the partner's name intact.
          partner: bidiIsolate(partner),
        })
      : t["einvoicing.appoint.environmentUnknownNotice"];
  return (
    <p
      className="rounded-lg bg-surface-sunken p-4 text-small text-muted-foreground"
      data-testid={testId}
      data-mode={mode}
    >
      {text}
    </p>
  );
}
