import { Button } from "@/components/ui/button";
import { useTranslation } from "@/lib/i18n";

/** The server says an earlier save from this page already went through (or was voided/deleted). */
export function RequestKeyRefusedNotice({
  message,
  onStartNew,
}: {
  message: string;
  onStartNew(): void;
}) {
  const { t } = useTranslation(["forms"]);
  return (
    <div
      role="alert"
      data-testid="request-key-refused-notice"
      className="space-y-3 rounded-md border border-warning/40 bg-warning-subtle p-3 text-sm text-warning-subtle-foreground"
    >
      <p>{message}</p>
      <Button type="button" variant="outline" data-testid="button-start-new" onClick={onStartNew}>
        {t["forms.requestKey.startNew"]}
      </Button>
    </div>
  );
}
