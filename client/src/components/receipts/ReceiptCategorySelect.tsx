import { FormControl } from "@/components/ui/form";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";

export interface ReceiptCategoryOption {
  readonly value: string;
  readonly labelKey: string;
}

// eslint-disable-next-line react-refresh/only-export-components -- shared category option list co-located with its Select
export const RECEIPT_CATEGORY_OPTIONS: readonly ReceiptCategoryOption[] = [
  { value: "Office Supplies", labelKey: "pageLabels.officeSupplies" },
  { value: "Meals", labelKey: "pages.receiptsCategoryMeals" },
  { value: "Meals & Entertainment", labelKey: "pageLabels.mealsEntertainment" },
  { value: "Travel", labelKey: "pages.travel" },
  { value: "Utilities", labelKey: "pages.utilities" },
  { value: "Marketing", labelKey: "pageLabels.marketing" },
  { value: "Software", labelKey: "pageLabels.software" },
  { value: "Equipment", labelKey: "pages.equipment" },
  { value: "Communication", labelKey: "pageLabels.communication" },
  { value: "Professional Services", labelKey: "pages.professionalServices" },
  { value: "Insurance", labelKey: "pages.insurance" },
  { value: "Maintenance", labelKey: "pages.maintenance" },
  { value: "Rent", labelKey: "pages.receiptsCategoryRent" },
  { value: "Other", labelKey: "pages.other" },
] as const;

const KNOWN_RECEIPT_CATEGORIES = new Set(RECEIPT_CATEGORY_OPTIONS.map((option) => option.value));

export interface ReceiptCategorySelectProps {
  value: string | null | undefined;
  onValueChange: (value: string) => void;
  triggerTestId: string;
  placeholder: string;
  t: Record<string, string>;
  className?: string;
  /** Wrap SelectTrigger in FormControl when rendered inside a react-hook-form FormField. */
  withinFormControl?: boolean;
}

export function ReceiptCategorySelect({
  value,
  onValueChange,
  triggerTestId,
  placeholder,
  t,
  className,
  withinFormControl = false,
}: ReceiptCategorySelectProps) {
  const normalizedValue = value ?? "";
  const isCustomValue = normalizedValue !== "" && !KNOWN_RECEIPT_CATEGORIES.has(normalizedValue);

  const trigger = (
    <SelectTrigger className={className} data-testid={triggerTestId}>
      <SelectValue placeholder={placeholder} />
    </SelectTrigger>
  );

  return (
    <Select value={normalizedValue} onValueChange={onValueChange}>
      {withinFormControl ? <FormControl>{trigger}</FormControl> : trigger}
      <SelectContent>
        {isCustomValue && (
          <SelectItem value={normalizedValue} data-value={normalizedValue}>
            {normalizedValue}
          </SelectItem>
        )}
        {RECEIPT_CATEGORY_OPTIONS.map((option) => (
          <SelectItem key={option.value} value={option.value} data-value={option.value}>
            {t[option.labelKey] || option.value}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
