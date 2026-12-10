import { useEffect, useState } from "react";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { useTranslation } from "@/lib/i18n";
import { registerSessionEndedOpener } from "@/lib/session-ended";

/**
 * The one prompt for "your session ended while you were typing" (lib/session-ended.ts). It only
 * explains; Escape or Close keeps the form, and the person saves again themselves.
 */
export function SessionEndedDialog() {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  useEffect(() => registerSessionEndedOpener(() => setOpen(true)), []);

  return (
    <Dialog open={open} onOpenChange={setOpen}>
      <DialogContent size="md" data-testid="dialog-session-ended">
        <DialogHeader>
          <DialogTitle>{t["components.sessionEnded.title"]}</DialogTitle>
          <DialogDescription>{t["components.sessionEnded.description"]}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button
            type="button"
            variant="outline"
            onClick={() => setOpen(false)}
            data-testid="button-session-ended-close"
          >
            {t["components.sessionEnded.close"]}
          </Button>
          <Button asChild data-testid="link-session-ended-sign-in">
            <a href="/login" target="_blank" rel="noopener noreferrer">
              {t["components.sessionEnded.signIn"]}
            </a>
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
