import { Info } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useTranslation } from "@/lib/i18n";

export function DebitNoteRecordedHint({ detail, testId }: { detail: string; testId: string }) {
  const { t } = useTranslation();
  return (
    <Popover>
      <PopoverTrigger asChild>
        <Button
          type="button"
          variant="ghost"
          size="icon-sm"
          className="ms-1 h-6 w-6 align-middle text-muted-foreground hover:text-foreground"
          aria-label={t["purchases.debitNote.howRecorded"]}
          data-testid={testId}
        >
          <Info className="h-3.5 w-3.5" aria-hidden />
        </Button>
      </PopoverTrigger>
      <PopoverContent align="start" className="text-sm leading-relaxed">
        {detail}
      </PopoverContent>
    </Popover>
  );
}
