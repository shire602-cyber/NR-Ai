import { useCallback, useRef, useState, type ReactNode } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { useTranslation } from "@/lib/i18n";

export interface ConfirmOptions {
  /** Already-translated description shown under the title. */
  description: string;
  /** Already-translated title; defaults to the generic "Are you sure?" copy. */
  title?: string;
  /** Already-translated confirm label; defaults to "Delete". */
  confirmLabel?: string;
  /** Styles the confirm button as destructive (default true). */
  destructive?: boolean;
}

interface ConfirmRequest extends ConfirmOptions {
  resolve: (ok: boolean) => void;
}

// Mounted only while a request is pending, so it needs no effect to reset state (T-219).
// eslint-disable-next-line react-refresh/only-export-components -- the hook and its private view are one unit
function ConfirmDialogView({
  request,
  onSettle,
}: {
  request: ConfirmRequest;
  onSettle: (ok: boolean) => void;
}) {
  const { t } = useTranslation();
  return (
    <AlertDialog open onOpenChange={(open) => !open && onSettle(false)}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{request.title ?? t["common.confirmTitle"]}</AlertDialogTitle>
          <AlertDialogDescription>{request.description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel data-testid="button-confirm-cancel">
            {t["common.cancel"]}
          </AlertDialogCancel>
          <AlertDialogAction
            className={
              request.destructive === false
                ? undefined
                : "bg-destructive text-destructive-foreground hover:bg-destructive/90"
            }
            onClick={() => onSettle(true)}
            data-testid="button-confirm-accept"
          >
            {request.confirmLabel ?? t["common.confirmDelete"]}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/**
 * In-app replacement for window.confirm. `confirm(opts)` resolves true on Confirm and false on
 * Cancel/Escape; render `confirmDialog` once in the page's JSX.
 */
export function useConfirm(): {
  confirm(options: ConfirmOptions): Promise<boolean>;
  confirmDialog: ReactNode;
} {
  const [request, setRequest] = useState<ConfirmRequest | null>(null);
  const pending = useRef<ConfirmRequest | null>(null);

  const confirm = useCallback((options: ConfirmOptions): Promise<boolean> => {
    return new Promise((resolve) => {
      const next = { ...options, resolve };
      pending.current = next;
      setRequest(next);
    });
  }, []);

  const settle = useCallback((ok: boolean) => {
    pending.current?.resolve(ok);
    pending.current = null;
    setRequest(null);
  }, []);

  return {
    confirm,
    confirmDialog: request ? <ConfirmDialogView request={request} onSettle={settle} /> : null,
  };
}
