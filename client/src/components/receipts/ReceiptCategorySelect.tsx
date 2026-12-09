import { FormControl } from "@/components/ui/form";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { RECEIPT_CATEGORY_OPTIONS, receiptCategoryLabel } from "@/lib/receiptSearch";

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
            {receiptCategoryLabel(t, normalizedValue)}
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
