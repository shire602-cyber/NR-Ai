/** T-433: the other side's amount for a transfer between accounts of different currencies. */
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useTranslation } from "@/lib/i18n";

export function TransferOtherAmount({
  currency,
  value,
  onChange,
}: {
  currency: string;
  value: string;
  onChange: (v: string) => void;
}) {
  const { t } = useTranslation();
  const tr = (k: string) => t[k] ?? k;
  return (
    <div className="sm:col-span-2" data-testid="transfer-other-amount">
      <Label htmlFor="transfer-other-amount-input">
        {tr("banking.line.otherAmount")} ({currency})
      </Label>
      <Input
        id="transfer-other-amount-input"
        data-testid="input-transfer-other-amount"
        inputMode="decimal"
        value={value}
        onChange={(e) => onChange(e.target.value)}
        dir="ltr"
        className="text-end"
      />
      <p className="text-xs text-muted-foreground mt-1">{tr("banking.line.otherAmountHint")}</p>
    </div>
  );
}
