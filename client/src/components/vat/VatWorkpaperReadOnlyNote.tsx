// T-760: a client who linked the firm at "view" level keeps the workpaper readable but not editable.
import { T } from "@/components/layout/T";

/** True when the caller firm's link to this client is view-only (writes are refused by the server). */
export function isWorkpaperReadOnly(accessLevel: string | null | undefined): boolean {
  return accessLevel === "view";
}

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
