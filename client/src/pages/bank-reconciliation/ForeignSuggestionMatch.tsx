/**
 * T-458: "Match with rate" for a flagged foreign-currency suggestion (T-429). Opens the T-421
 * single-document flow prefilled with the suggestion's document, its open amount in the document
 * currency and its booking rate; the user can edit both. The match goes through the existing
 * bank-statement match endpoint, so settlement is unchanged.
 */
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { useTranslation } from "@/lib/i18n";
import { ForeignDocMatch } from "./ForeignDocMatch";
import type { ForeignSuggestion, MatchDocument } from "./foreign-match-logic";

export function MatchWithRateButton({
  testId,
  disabled,
  onClick,
}: {
  testId: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  const { t } = useTranslation();
  return (
    <Button
      size="sm"
      variant="outline"
      type="button"
      disabled={disabled}
      onClick={onClick}
      data-testid={testId}
    >
      {t["banking.suggest.matchWithRate"] ?? "banking.suggest.matchWithRate"}
    </Button>
  );
}

export function ForeignSuggestionMatchDialog({
  open,
  onOpenChange,
  companyId,
  transactionId,
  lineAmount,
  lineCurrency,
  suggestion,
  canSubmit,
  onDone,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  companyId: string;
  transactionId: string;
  lineAmount: number;
  lineCurrency: string;
  suggestion: ForeignSuggestion;
  canSubmit: () => boolean;
  /** Called after a successful match (the caller refreshes its suggestions). */
  onDone: () => void;
}) {
  const { t } = useTranslation();
  const openAmount = suggestion.documentOpenAmount ?? 0;
  const bookingRate = suggestion.documentBookingRate ?? 0;
  const doc: MatchDocument = {
    id: suggestion.matchedId,
    type: suggestion.matchedType === "bill" ? "bill" : "invoice",
    number: suggestion.matchedDescription ?? "",
    party: "",
    currency: (suggestion.documentCurrency ?? "").toUpperCase(),
    rate: bookingRate > 0 ? bookingRate : 1,
    openBalance: openAmount,
    status: "sent",
  };
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="sm:max-w-xl" data-testid="foreign-suggestion-dialog">
        <DialogHeader>
          <DialogTitle>{t["banking.suggest.matchWithRateTitle"]}</DialogTitle>
          <DialogDescription>{t["banking.suggest.matchWithRateBody"]}</DialogDescription>
        </DialogHeader>
        <ForeignDocMatch
          companyId={companyId}
          transactionId={transactionId}
          lineAmount={lineAmount}
          lineCurrency={lineCurrency}
          doc={doc}
          initialAmount={openAmount.toFixed(2)}
          canSubmit={canSubmit}
          onDone={() => {
            onOpenChange(false);
            onDone();
          }}
        />
      </DialogContent>
    </Dialog>
  );
}
