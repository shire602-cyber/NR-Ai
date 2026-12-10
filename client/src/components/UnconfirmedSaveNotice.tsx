import { useEffect, useId, useRef } from "react";
import { AlertTriangle } from "lucide-react";
import { useTranslation } from "@/lib/i18n";

export function UnconfirmedSaveNotice({
  noun,
  confirmed,
  onConfirmedChange,
}: {
  noun: "payments" | "creditNotes" | "sales" | "stockMovements";
  confirmed: boolean;
  onConfirmedChange(v: boolean): void;
}) {
  const { t } = useTranslation(["forms"]);
  const checkboxId = useId();
  const ref = useRef<HTMLDivElement>(null);
  // The notice can be far from the Save button: bring it into view and focus it.
  useEffect(() => {
    ref.current?.scrollIntoView?.({ block: "center" });
    ref.current?.focus({ preventScroll: true });
  }, []);
  const message = t[`forms.unconfirmed.${noun}`];

  return (
    <div
      ref={ref}
      tabIndex={-1}
      role="alert"
      data-testid="unconfirmed-save-notice"
      className="space-y-3 rounded-md border border-warning/40 bg-warning-subtle p-3 text-sm text-warning-subtle-foreground"
    >
      <div className="flex items-start gap-2.5">
        <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden />
        <p className="min-w-0 flex-1 text-start">{message}</p>
      </div>
      <label
        htmlFor={checkboxId}
        className="flex cursor-pointer items-start gap-2.5 ps-6 text-start text-sm font-medium"
      >
        <input
          id={checkboxId}
          type="checkbox"
          checked={confirmed}
          onChange={(e) => onConfirmedChange(e.target.checked)}
          data-testid="checkbox-unconfirmed-save"
          className="mt-0.5 h-4 w-4 shrink-0 rounded border-border-strong accent-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
        />
        <span>{t["forms.unconfirmed.confirm"]}</span>
      </label>
    </div>
  );
}
