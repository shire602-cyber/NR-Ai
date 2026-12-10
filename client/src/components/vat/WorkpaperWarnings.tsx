import { AlertTriangle } from "lucide-react";
import { useTranslation } from "@/lib/i18n";
import { SERVER_ERROR_NAMESPACES, localizeServerWarning } from "@/lib/validation-messages";

export interface WorkpaperWarning {
  code: string;
  message: string;
}

/**
 * T-2022: server warnings on a VAT workpaper detail (e.g. IMPORT_RECOVERY_MIRROR_OFF), shown in
 * one banner list by both the company panel and the firm workspace dialog. Arabic mode shows the
 * serverErrors catalog copy, never the English server sentence.
 */
export function WorkpaperWarnings({ warnings }: { warnings?: WorkpaperWarning[] | null }) {
  // Loads the serverErrors catalog so localizeServerWarning has the Arabic copy.
  useTranslation(SERVER_ERROR_NAMESPACES);
  if (!warnings || warnings.length === 0) return null;
  return (
    <ul className="space-y-2" data-testid="list-vat-workpaper-warnings">
      {warnings.map((w) => (
        <li
          key={w.code}
          className="flex items-start gap-2 rounded-lg border border-warning/40 bg-warning-subtle p-3 text-sm"
          data-testid={`vat-workpaper-warning-${w.code}`}
        >
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-warning" />
          <span role="alert">{localizeServerWarning(w)}</span>
        </li>
      ))}
    </ul>
  );
}
