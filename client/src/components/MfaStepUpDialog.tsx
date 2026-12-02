import { useEffect, useRef, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useTranslation } from "@/lib/i18n";
import { registerStepUpPrompter } from "@/lib/mfa-step-up";
import { SecurityApiError, securityFetch } from "@/lib/securityApi";

/**
 * T-250: the one prompt for MFA_STEP_UP_REQUIRED. apiRequest replays the refused request after
 * it resolves true (lib/mfa-step-up.ts).
 */
export function MfaStepUpDialog() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const resolver = useRef<((ok: boolean) => void) | null>(null);

  useEffect(
    () =>
      registerStepUpPrompter(
        () =>
          new Promise<boolean>((resolve) => {
            resolver.current?.(false);
            resolver.current = resolve;
            setCode("");
            setError(null);
            setOpen(true);
          })
      ),
    []
  );

  const finish = (ok: boolean) => {
    resolver.current?.(ok);
    resolver.current = null;
    setOpen(false);
    setBusy(false);
  };

  const submit = async () => {
    const trimmed = code.trim();
    if (trimmed.length < 6 || busy) return;
    setBusy(true);
    setError(null);
    try {
      await securityFetch("POST", "/api/auth/mfa/step-up", { code: trimmed });
      finish(true);
    } catch (err) {
      setBusy(false);
      if (err instanceof SecurityApiError && err.status === 429) {
        setError(t["components.authErrors.codesLocked"]);
      } else {
        setError(
          err instanceof SecurityApiError && err.message
            ? err.message
            : t["components.stepUp.failed"]
        );
      }
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && finish(false)}>
      <DialogContent size="md" data-testid="dialog-mfa-step-up">
        <DialogHeader>
          <DialogTitle>{t["components.stepUp.title"]}</DialogTitle>
          <DialogDescription>{t["components.stepUp.description"]}</DialogDescription>
        </DialogHeader>
        <form
          className="space-y-3"
          onSubmit={(e) => {
            e.preventDefault();
            void submit();
          }}
        >
          <Label htmlFor="mfa-step-up-code">{t["components.stepUp.codeLabel"]}</Label>
          <Input
            id="mfa-step-up-code"
            data-testid="input-mfa-step-up-code"
            dir="ltr"
            className="text-start"
            autoComplete="one-time-code"
            inputMode="text"
            maxLength={32}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            autoFocus
          />
          {error && (
            <p
              className="text-sm text-destructive"
              role="alert"
              data-testid="text-mfa-step-up-error"
            >
              {error}
            </p>
          )}
          <DialogFooter>
            <Button
              type="button"
              variant="outline"
              onClick={() => finish(false)}
              data-testid="button-mfa-step-up-cancel"
            >
              {t["components.stepUp.cancel"]}
            </Button>
            <Button
              type="submit"
              disabled={code.trim().length < 6 || busy}
              data-testid="button-mfa-step-up-verify"
            >
              {t["components.stepUp.verify"]}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
