/**
 * Expense receipt PDFs (single receipt, A5; filtered export, A4) in the "Ledger" layout.
 *
 * Figures are the stored ones: `receipts.amount` is the net subtotal and the receipt total is
 * amount + vatAmount, exactly as the receipts list shows them. OCR text is never printed.
 */
import type { Company, Receipt } from "../../shared/schema";
import { filsToNumber, sumFils, tryToFils } from "../../shared/money";
import { pdfLocale } from "./pdf-fonts";
import { bi, companyDetails, date, Ledger, money, sellerIdentity } from "./pdf-ledger";

type ReceiptLike = Pick<
  Receipt,
  "id" | "merchant" | "date" | "category" | "currency" | "amount" | "vatAmount"
>;

const total = (r: ReceiptLike) => (r.amount ?? 0) + (r.vatAmount ?? 0);

function receiptMeta(ledger: Ledger, r: ReceiptLike) {
  ledger.meta([
    {
      label: bi("Merchant", "التاجر"),
      value: r.merchant || ledger.pair(bi("Not read", "غير مقروء"))[0],
    },
    { label: bi("Date", "التاريخ"), value: date(r.date) },
    {
      label: bi("Category", "الفئة"),
      value: r.category || ledger.pair(bi("Uncategorised", "غير مصنف"))[0],
    },
    { label: bi("Currency", "العملة"), value: r.currency || "AED" },
  ]);
}

function receiptTotals(ledger: Ledger, r: ReceiptLike, width?: number) {
  const cur = r.currency || "AED";
  const rows =
    r.vatAmount && r.vatAmount > 0
      ? [
          {
            label: bi("Amount before VAT", "المبلغ قبل الضريبة"),
            value: money(r.amount ?? 0, cur),
          },
          { label: bi("VAT", "الضريبة"), value: money(r.vatAmount, cur) },
        ]
      : [];
  ledger.totals(rows, { label: bi("Total", "الإجمالي"), value: money(total(r), cur) }, { width });
}

interface CurrencyTotals {
  currency: string;
  vat: number;
  total: number;
}

/**
 * Totals per receipt currency. Receipt amounts are stored in the receipt's own currency and are
 * never converted here, so amounts of different currencies are never added into one figure.
 * Sums run in integer fils.
 */
export function receiptTotalsByCurrency(receipts: ReceiptLike[]): CurrencyTotals[] {
  const fils = (v: number | null | undefined) => tryToFils(v ?? 0, { rounding: "halfUp" }) ?? 0;
  const groups = new Map<string, { vat: number[]; total: number[] }>();
  for (const r of receipts) {
    const currency = (r.currency || "AED").toUpperCase();
    const g = groups.get(currency) ?? { vat: [], total: [] };
    g.vat.push(fils(r.vatAmount));
    g.total.push(fils(r.amount) + fils(r.vatAmount));
    groups.set(currency, g);
  }
  return Array.from(groups, ([currency, g]) => ({
    currency,
    vat: filsToNumber(sumFils(g.vat)),
    total: filsToNumber(sumFils(g.total)),
  }));
}

/** One receipt on an A5 page. */
export function renderReceiptPdf(r: ReceiptLike, company: Company): Promise<Buffer> {
  const ledger = new Ledger({
    locale: pdfLocale(company),
    size: "A5",
    info: { Title: `Receipt ${r.merchant ?? r.id}`, Author: company.name },
  });
  ledger.header({
    companyName: sellerIdentity(company, ledger.locale).name,
    details: companyDetails(ledger, { trn: company.trnVatNumber }),
    title: bi("Expense receipt", "إيصال مصروف"),
  });
  receiptMeta(ledger, r);
  receiptTotals(ledger, r, ledger.width);
  return ledger.finish();
}

/** Filtered receipts export: a summary table, then one page per receipt. */
export function renderReceiptsExportPdf(
  receipts: ReceiptLike[],
  company: Company,
  filters: { from?: string; to?: string; category?: string }
): Promise<Buffer> {
  const ledger = new Ledger({
    locale: pdfLocale(company),
    info: { Title: "Expense receipts", Author: company.name },
  });
  const byCurrency = receiptTotalsByCurrency(receipts);
  const range =
    filters.from && filters.to
      ? `${date(filters.from)} – ${date(filters.to)}`
      : filters.from
        ? ledger.pair(bi(`From ${date(filters.from)}`, `من ${date(filters.from)}`))[0]
        : filters.to
          ? ledger.pair(bi(`To ${date(filters.to)}`, `حتى ${date(filters.to)}`))[0]
          : ledger.pair(bi("All dates", "كل التواريخ"))[0];

  ledger.header({
    companyName: sellerIdentity(company, ledger.locale).name,
    details: companyDetails(ledger, { trn: company.trnVatNumber }),
    title: bi("Expense receipts", "إيصالات المصروفات"),
    subtitle: range,
  });
  ledger.meta([
    { label: bi("Period", "الفترة"), value: range },
    {
      label: bi("Category", "الفئة"),
      value: filters.category && filters.category !== "all" ? filters.category : null,
    },
    { label: bi("Receipts", "عدد الإيصالات"), value: String(receipts.length) },
  ]);
  ledger.table(
    [
      { key: "n", label: bi("#", "#"), weight: 0.4 },
      { key: "date", label: bi("Date", "التاريخ"), weight: 1.1 },
      { key: "merchant", label: bi("Merchant", "التاجر"), weight: 2.4 },
      { key: "category", label: bi("Category", "الفئة"), weight: 1.6 },
      { key: "amount", label: bi("Amount", "المبلغ"), weight: 1.5, align: "end" },
    ],
    receipts.map((r, i) => ({
      cells: {
        n: String(i + 1),
        date: date(r.date),
        merchant: r.merchant || "—",
        category: r.category || "—",
        amount: money(total(r), r.currency || "AED"),
      },
    })),
    { size: 8.5 }
  );
  if (byCurrency.length <= 1) {
    const only = byCurrency[0] ?? { currency: "AED", vat: 0, total: 0 };
    ledger.totals(
      only.vat > 0
        ? [{ label: bi("Total VAT", "إجمالي الضريبة"), value: money(only.vat, only.currency) }]
        : [],
      { label: bi("Total", "الإجمالي"), value: money(only.total, only.currency) }
    );
  } else {
    // Mixed currencies: one total per currency, never a single summed figure.
    ledger.totals(
      byCurrency.flatMap((t) => [
        ...(t.vat > 0
          ? [
              {
                label: bi(`Total VAT (${t.currency})`, `إجمالي الضريبة (${t.currency})`),
                value: money(t.vat, t.currency),
              },
            ]
          : []),
        {
          label: bi(`Total (${t.currency})`, `الإجمالي (${t.currency})`),
          value: money(t.total, t.currency),
          bold: true,
        },
      ])
    );
  }

  for (const r of receipts) {
    ledger.doc.addPage();
    ledger.y = ledger.margin;
    ledger.header({
      companyName: sellerIdentity(company, ledger.locale).name,
      details: [],
      title: bi("Expense receipt", "إيصال مصروف"),
    });
    receiptMeta(ledger, r);
    receiptTotals(ledger, r);
  }
  return ledger.finish();
}
