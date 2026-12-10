import { useState } from "react";
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/lib/i18n";

/**
 * Edit conflict on a draft invoice (server: 409 DRAFT_CHANGED). What the person typed stays in the
 * form until they choose (mounted only while a conflict is open, so each one starts unconfirmed): load the latest saved draft (after a warning that it replaces what they
 * typed), save their version anyway, or keep editing.
 */
export function DraftChangedDialog({
  open,
  busy = false,
  onLoadLatest,
  onSaveAnyway,
  onKeepEditing,
}: {
  open: boolean;
  busy?: boolean;
  onLoadLatest: () => void;
  onSaveAnyway: () => void;
  onKeepEditing: () => void;
}) {
  const { t } = useTranslation();
  const [confirmingLoad, setConfirmingLoad] = useState(false);

  return (
    <AlertDialog open={open} onOpenChange={(o) => !o && !busy && onKeepEditing()}>
      <AlertDialogContent data-testid="dialog-draft-changed" data-leave-guard-ignore="">
        <AlertDialogHeader>
          <AlertDialogTitle>{t["invoices.draftChanged.title"]}</AlertDialogTitle>
          <AlertDialogDescription>
            {confirmingLoad
              ? t["invoices.draftChanged.loadWarning"]
              : t["invoices.draftChanged.body"]}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy} data-testid="button-draft-changed-keep-editing">
            {t["invoices.draftChanged.keepEditing"]}
          </AlertDialogCancel>
          {confirmingLoad ? (
            <Button
              variant="destructive"
              disabled={busy}
              onClick={onLoadLatest}
              data-testid="button-draft-changed-confirm-load"
            >
              {t["invoices.draftChanged.confirmLoad"]}
            </Button>
          ) : (
            <Button
              variant="outline"
              disabled={busy}
              onClick={() => setConfirmingLoad(true)}
              data-testid="button-draft-changed-load-latest"
            >
              {t["invoices.draftChanged.loadLatest"]}
            </Button>
          )}
          <Button
            disabled={busy}
            onClick={onSaveAnyway}
            data-testid="button-draft-changed-save-mine"
          >
            {t["invoices.draftChanged.saveMine"]}
          </Button>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
