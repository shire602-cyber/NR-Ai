// Header filter for the balance sheet: as-of presets and one date, instead of period presets.
import { Button } from "@/components/ui/button";
import { DatePicker } from "@/components/ui/date-picker";
import { uaeToday } from "@shared/uae-date";
import { useTranslation } from "@/lib/i18n";
import {
  BALANCE_SHEET_AS_OF_PRESET_IDS,
  balanceSheetAsOfForPreset,
  effectiveBalanceSheetAsOf,
  matchBalanceSheetAsOfPreset,
  type BalanceSheetAsOfPresetId,
} from "../model/balanceSheetAsOf";

const PRESET_LABEL_KEYS: Record<BalanceSheetAsOfPresetId, string> = {
  today: "reportCenter.bsAsOf.today",
  "end-of-last-month": "reportCenter.bsAsOf.endOfLastMonth",
  "end-of-last-quarter": "reportCenter.bsAsOf.endOfLastQuarter",
  "end-of-last-year": "reportCenter.bsAsOf.endOfLastYear",
};

export function BalanceSheetAsOfFilter({
  asOf,
  onChange,
}: {
  asOf: string;
  onChange: (asOf: string) => void;
}) {
  const { t } = useTranslation();
  const today = uaeToday();
  const active = matchBalanceSheetAsOfPreset(asOf, today);
  return (
    <div
      className="flex flex-wrap items-center gap-2"
      role="group"
      aria-label={t["reportCenter.bsAsOf.presetsAria"]}
      data-testid="balance-sheet-as-of-filter"
    >
      {BALANCE_SHEET_AS_OF_PRESET_IDS.map((id) => (
        <Button
          key={id}
          type="button"
          size="sm"
          variant={active === id ? "default" : "outline"}
          aria-pressed={active === id}
          onClick={() => onChange(balanceSheetAsOfForPreset(id, today))}
          data-testid={`button-bs-as-of-${id}`}
        >
          {t[PRESET_LABEL_KEYS[id]]}
        </Button>
      ))}
      <DatePicker
        value={asOf}
        max={today}
        onChange={(value) => value && onChange(effectiveBalanceSheetAsOf(value, today))}
        placeholder={t["reportCenter.bsAsOf.pickDate"]}
        aria-label={t["reportCenter.bsAsOf.label"]}
        data-testid="input-bs-as-of-date"
      />
    </div>
  );
}
