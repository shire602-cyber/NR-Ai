import { UNKNOWN_RECEIPT_MERCHANT } from "@shared/receipt-ocr-parser";

/** Text filter for the saved-receipts list: merchant, category and amount, case/diacritic-insensitive. */
type SearchableReceipt = {
  merchant?: string | null;
  category?: string | null;
  amount?: number | string | null;
};

export interface ReceiptCategoryOption {
  readonly value: string;
  readonly labelKey: string;
}

/** Offered receipt categories, shared by OCR review, Edit receipt, and search labels. */
export const RECEIPT_CATEGORY_OPTIONS: readonly ReceiptCategoryOption[] = [
  { value: "Office Supplies", labelKey: "pageLabels.officeSupplies" },
  { value: "Meals", labelKey: "forms.claim.cat.Meals" },
  { value: "Travel", labelKey: "pages.travel" },
  { value: "Utilities", labelKey: "pages.utilities" },
  { value: "Marketing", labelKey: "pageLabels.marketing" },
  { value: "Equipment", labelKey: "pages.equipment" },
  { value: "Communication", labelKey: "pageLabels.communication" },
  { value: "Professional Services", labelKey: "pages.professionalServices" },
  { value: "Insurance", labelKey: "pages.insurance" },
  { value: "Maintenance", labelKey: "pages.maintenance" },
  { value: "Rent", labelKey: "pages.receiptsCategoryRent" },
  { value: "Other", labelKey: "pages.other" },
  { value: "Software", labelKey: "pageLabels.software" },
] as const;

/** Display label for a stored (English) receipt category; unknown categories show as stored. */
const RECEIPT_CATEGORY_KEYS: Record<string, string> = {
  ...Object.fromEntries(RECEIPT_CATEGORY_OPTIONS.map((option) => [option.value, option.labelKey])),
  "Meals & Entertainment": "pageLabels.mealsEntertainment",
};

export function receiptCategoryLabel(t: Record<string, string>, category: string): string {
  const key = RECEIPT_CATEGORY_KEYS[category];
  return (key && t[key]) || category;
}

/** Stored values that mean "no merchant" (the current placeholder and the legacy one). */
const UNKNOWN_MERCHANT_VALUES = new Set([UNKNOWN_RECEIPT_MERCHANT, "Unknown"]); // i18n-ignore: stored data value, not UI copy

/** The stored merchant as typed, or "" for blanks and placeholders. Display only. */
export function knownReceiptMerchant(merchant?: string | null): string {
  const raw = merchant ?? "";
  const trimmed = raw.trim();
  return !trimmed || UNKNOWN_MERCHANT_VALUES.has(trimmed) ? "" : raw;
}

export function receiptMerchantLabel(t: Record<string, string>, merchant?: string | null): string {
  return knownReceiptMerchant(merchant) || t["screens.unknownMerchant"];
}

const normalise = (value: string) =>
  value
    .normalize("NFKD")
    .replace(/[ً-ٰٟ]/g, "")
    .toLowerCase()
    .trim();

export function matchesReceiptSearch(
  receipt: SearchableReceipt,
  query: string,
  t: Record<string, string>
): boolean {
  const needle = normalise(query);
  if (!needle) return true;
  const merchantLabel = receiptMerchantLabel(t, receipt.merchant);
  const haystack = normalise(
    [
      receipt.merchant,
      receipt.category,
      receipt.amount != null ? String(receipt.amount) : "",
      receipt.category && receiptCategoryLabel(t, receipt.category),
      // The localized "unknown merchant" label shown for blanks and placeholders.
      merchantLabel !== receipt.merchant && merchantLabel,
    ]
      .filter(Boolean)
      .join(" ")
  );
  return haystack.includes(needle);
}
