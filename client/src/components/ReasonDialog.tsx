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
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";

interface ReasonDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  /** Optional context shown under the title (e.g. a warning about what the action posts). */
  description?: string;
  label: string;
  confirmLabel: string;
  cancelLabel: string;
  /** Called with the trimmed, non-empty reason. */
  onConfirm: (reason: string) => void;
}

/** In-app replacement for window.prompt: a required, localised reason for an audited action. */
export function ReasonDialog({
  open,
  onOpenChange,
  title,
  description,
  label,
  confirmLabel,
  cancelLabel,
  onConfirm,
}: ReasonDialogProps) {
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      {/* The content unmounts on close, so the body below starts empty on every open. */}
      <ReasonDialogBody
        title={title}
        description={description}
        label={label}
        confirmLabel={confirmLabel}
        cancelLabel={cancelLabel}
        onConfirm={(reason) => {
          onConfirm(reason);
          onOpenChange(false);
        }}
      />
    </AlertDialog>
  );
}

function ReasonDialogBody({
  title,
  description,
  label,
  confirmLabel,
  cancelLabel,
  onConfirm,
}: Omit<ReasonDialogProps, "open" | "onOpenChange">) {
  const [reason, setReason] = useState("");
  const trimmed = reason.trim();
  return (
    <AlertDialogContent {...(description ? {} : { "aria-describedby": undefined })}>
      <AlertDialogHeader>
        <AlertDialogTitle>{title}</AlertDialogTitle>
        {description ? <AlertDialogDescription>{description}</AlertDialogDescription> : null}
      </AlertDialogHeader>
      <div className="space-y-2">
        <Label htmlFor="reason-dialog-input">{label}</Label>
        <Textarea
          id="reason-dialog-input"
          data-testid="reason-dialog-input"
          value={reason}
          onChange={(e) => setReason(e.target.value)}
          rows={3}
          required
          autoFocus
        />
      </div>
      <AlertDialogFooter>
        <AlertDialogCancel>{cancelLabel}</AlertDialogCancel>
        <Button
          type="button"
          data-testid="reason-dialog-confirm"
          disabled={!trimmed}
          onClick={() => {
            if (!trimmed) return;
            onConfirm(trimmed);
          }}
        >
          {confirmLabel}
        </Button>
      </AlertDialogFooter>
    </AlertDialogContent>
  );
}
