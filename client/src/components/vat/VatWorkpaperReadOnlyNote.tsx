// T-760: a client who linked the firm at "view" level keeps the workpaper readable but not editable.
import { T } from "@/components/layout/T";
import { isWorkpaperReadOnly } from "@/lib/vat-workpaper-access";

export function VatWorkpaperReadOnlyNote({ accessLevel }: { accessLevel?: string | null }) {
  if (!isWorkpaperReadOnly(accessLevel)) return null;
  return (
    <p
      role="status"
      data-testid="vat-workpaper-read-only-note"
      className="rounded-md bg-warning-subtle p-3 text-start text-small text-warning-subtle-foreground"
    >
      <T k="components.vwReadOnlyLink" />
    </p>
  );
}
