import { Button } from "@/components/ui/button";
import { formatMessage, useTranslation } from "@/lib/i18n";
import type { RecurringFormLine } from "@/lib/recurring-lines";

type Named = { id: string; name?: string | null; nameEn?: string | null; nameAr?: string | null };

/** Which lookups have loaded: a reference is only called gone once its list has arrived. */
export interface RecurringRefLists {
  products?: Named[];
  costCentres?: Named[];
  accounts?: Named[];
}

type RefKey = "productId" | "costCenterId" | "revenueAccountId";

/**
 * T-1080: read-only captions for what a recurring template line carries but the editor cannot
 * edit (discount, product, cost centre, income account, margin scheme). A reference whose row
 * is gone is shown with a message and a button to clear it.
 */
export function RecurringLineCaptions({
  line,
  lists,
  onClear,
}: {
  line: Partial<RecurringFormLine> | undefined;
  lists: RecurringRefLists;
  onClear: (key: RefKey) => void;
}) {
  const { t, locale } = useTranslation();
  if (!line) return null;
  const label = (n: Named | undefined) =>
    (locale === "ar" ? n?.nameAr : n?.nameEn) || n?.name || n?.nameEn || n?.nameAr || "";
  const refs: Array<[RefKey, Named[] | undefined, string, string]> = [
    [
      "productId",
      lists.products,
      "invoices.recurring.line.product",
      "invoices.recurring.line.goneProduct",
    ],
    [
      "costCenterId",
      lists.costCentres,
      "invoices.recurring.line.costCentre",
      "invoices.recurring.line.goneCostCentre",
    ],
    [
      "revenueAccountId",
      lists.accounts,
      "invoices.recurring.line.incomeAccount",
      "invoices.recurring.line.goneIncomeAccount",
    ],
  ];
  const parts: string[] = [];
  if (line.discountType && line.discountValue !== undefined && Number(line.discountValue) > 0) {
    parts.push(
      formatMessage(
        t[
          line.discountType === "percent"
            ? "invoices.recurring.line.discountPercent"
            : "invoices.recurring.line.discountAmount"
        ],
        { value: Number(line.discountValue) }
      )
    );
  }
  if (line.marginScheme) parts.push(t["invoices.recurring.line.marginScheme"]);
  const gone: Array<[RefKey, string]> = [];
  for (const [key, list, caption, goneKey] of refs) {
    const id = line[key];
    if (!id) continue;
    if (!list) continue;
    const row = list.find((r) => r.id === id);
    if (row) parts.push(formatMessage(t[caption], { name: label(row) }));
    else gone.push([key, goneKey]);
  }
  if (parts.length === 0 && gone.length === 0 && !line.marginScheme) return null;
  return (
    <div
      className="mt-1 space-y-1 text-caption text-muted-foreground"
      data-testid="recurring-line-captions"
    >
      {parts.length > 0 && <p>{parts.join(" · ")}</p>}
      {line.marginScheme && <p>{t["invoices.recurring.line.marginLocked"]}</p>}
      {gone.map(([key, goneKey]) => (
        <p key={key} className="flex flex-wrap items-center gap-2 text-danger" role="alert">
          <span>{t[goneKey]}</span>
          <Button type="button" variant="outline" size="sm" onClick={() => onClear(key)}>
            {t["invoices.recurring.line.clear"]}
          </Button>
        </p>
      ))}
    </div>
  );
}
