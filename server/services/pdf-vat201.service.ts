/**
 * VAT 201 return PDF in the "Ledger" layout (PDFKit + Noto Sans / Noto Sans Arabic), so the
 * Arabic FTA heading, bilingual box labels and the company address render correctly (the old
 * client-side jsPDF export drew Arabic with Helvetica and read a non-existent `company.address`).
 *
 * Figures are the stored box values of the VAT return; nothing is recomputed here.
 */
import { companyAddressLine } from "../../client/src/lib/company-address";
import { ltr, pdfLocale } from "./pdf-fonts";
import {
  amount,
  bi,
  companyDetails,
  date,
  Ledger,
  money,
  sellerIdentity,
  type Bi,
} from "./pdf-ledger";

/** Arabic-capable heading lines, exported so the text path is unit-testable. */
export const VAT201_TITLE: Bi = bi(
  "VAT Return - VAT 201",
  "إقرار ضريبة القيمة المضافة - نموذج 201"
);
export const VAT201_AUTHORITY: Bi = bi("Federal Tax Authority", "الهيئة الاتحادية للضرائب");

type Num = number | string | null | undefined;
export type Vat201PdfReturn = Record<string, unknown> & {
  periodStart: Date | string;
  periodEnd: Date | string;
  dueDate: Date | string;
};

export interface Vat201PdfCompany {
  name: string;
  legalName?: string | null;
  legalNameAr?: string | null;
  locale?: string | null;
  trnVatNumber?: string | null;
  businessAddress?: string | null;
  addressAr?: string | null;
  addressStreet?: string | null;
  addressCity?: string | null;
  addressCountry?: string | null;
  emirate?: string | null;
}

const EMIRATES: Array<[string, string, string, string]> = [
  ["1a", "Abu Dhabi", "أبوظبي", "box1aAbuDhabi"],
  ["1b", "Dubai", "دبي", "box1bDubai"],
  ["1c", "Sharjah", "الشارقة", "box1cSharjah"],
  ["1d", "Ajman", "عجمان", "box1dAjman"],
  ["1e", "Umm Al Quwain", "أم القيوين", "box1eUmmAlQuwain"],
  ["1f", "Ras Al Khaimah", "رأس الخيمة", "box1fRasAlKhaimah"],
  ["1g", "Fujairah", "الفجيرة", "box1gFujairah"],
];

const n = (r: Vat201PdfReturn, key: string): Num => r[key] as Num;
const AMOUNT_COLUMNS = (() => {
  return [
    { key: "desc", label: bi("Description", "الوصف"), weight: 3.2 },
    {
      key: "amount",
      label: bi("Amount (AED)", "المبلغ (درهم)"),
      weight: 1.4,
      align: "end" as const,
    },
    { key: "vat", label: bi("VAT (AED)", "الضريبة (درهم)"), weight: 1.4, align: "end" as const },
    { key: "adj", label: bi("Adjustment", "التعديل"), weight: 1.2, align: "end" as const },
  ];
})();

/** The address line the PDF prints (structured fields first, legacy one-line address after). */
export function vat201AddressLine(company: Vat201PdfCompany): string {
  return companyAddressLine(company);
}

export function renderVat201Pdf(ret: Vat201PdfReturn, company: Vat201PdfCompany): Promise<Buffer> {
  const ledger = new Ledger({
    locale: pdfLocale(company),
    info: { Title: "VAT 201", Author: company.name },
  });
  const identity = sellerIdentity(company, ledger.locale);
  const address = vat201AddressLine(company);
  ledger.header({
    companyName: identity.name,
    details: companyDetails(ledger, {
      trn: company.trnVatNumber,
      address: address
        ? [address, ...identity.addresses.filter((a) => a !== address)]
        : identity.addresses,
    }),
    title: VAT201_TITLE,
    subtitle: ledger.pair(VAT201_AUTHORITY).join(" | "),
  });
  ledger.meta([
    {
      label: bi("VAT period", "فترة الضريبة"),
      value: `${date(ret.periodStart)} – ${date(ret.periodEnd)}`,
    },
    { label: bi("Due date", "تاريخ الاستحقاق"), value: date(ret.dueDate) },
    {
      label: bi("TRN", "الرقم الضريبي"),
      value: company.trnVatNumber ? ltr(company.trnVatNumber) : null,
    },
  ]);

  const cols = AMOUNT_COLUMNS;
  const row = (label: string, a: Num, v: Num | undefined, adj?: Num, bold = false) => ({
    bold,
    cells: {
      desc: label,
      amount: amount(a ?? 0),
      vat: v === undefined ? "" : amount(v ?? 0),
      adj: adj === undefined ? "" : amount(adj ?? 0),
    },
  });
  const lbl = (box: string, en: string, ar: string) =>
    ledger.pair(bi(`${box}. ${en}`, `${box}. ${ar}`))[0];

  ledger.section(bi("VAT on sales and all other outputs", "ضريبة المبيعات وجميع المخرجات الأخرى"));
  ledger.table(cols, [
    ...EMIRATES.map(([box, en, ar, key]) =>
      row(lbl(box, en, ar), n(ret, `${key}Amount`), n(ret, `${key}Vat`), n(ret, `${key}Adj`))
    ),
    row(
      lbl("2", "Tourist refunds", "استرداد السياح"),
      n(ret, "box2TouristRefundAmount"),
      n(ret, "box2TouristRefundVat")
    ),
    row(
      lbl("3", "Reverse charge", "الاحتساب العكسي"),
      n(ret, "box3ReverseChargeAmount"),
      n(ret, "box3ReverseChargeVat")
    ),
    row(lbl("4", "Zero rated", "الصفري"), n(ret, "box4ZeroRatedAmount"), undefined),
    row(lbl("5", "Exempt", "المعفاة"), n(ret, "box5ExemptAmount"), undefined),
    row(lbl("6", "Imports", "الواردات"), n(ret, "box6ImportsAmount"), n(ret, "box6ImportsVat")),
    row(
      lbl("7", "Import adjustments", "تعديلات الواردات"),
      n(ret, "box7ImportsAdjAmount"),
      n(ret, "box7ImportsAdjVat")
    ),
    row(
      lbl("8", "Total output", "إجمالي المخرجات"),
      n(ret, "box8TotalAmount"),
      n(ret, "box8TotalVat"),
      undefined,
      true
    ),
  ]);

  ledger.section(
    bi("VAT on expenses and all other inputs", "ضريبة المصروفات وجميع المدخلات الأخرى")
  );
  ledger.table(cols, [
    row(
      lbl("9", "Standard rated expenses", "المصروفات الخاضعة للنسبة الأساسية"),
      n(ret, "box9ExpensesAmount"),
      n(ret, "box9ExpensesVat"),
      n(ret, "box9ExpensesAdj")
    ),
    row(
      lbl("10", "Reverse charge (input)", "الاحتساب العكسي (مدخلات)"),
      n(ret, "box10ReverseChargeAmount"),
      n(ret, "box10ReverseChargeVat"),
      0
    ),
    row(
      lbl("11", "Total input", "إجمالي المدخلات"),
      n(ret, "box11TotalAmount"),
      n(ret, "box11TotalVat"),
      undefined,
      true
    ),
  ]);

  const net = Number(n(ret, "box14PayableTax") ?? 0);
  ledger.totals(
    [
      {
        label: bi("12. Total due tax", "12. إجمالي الضريبة المستحقة"),
        value: money(n(ret, "box12TotalDueTax") ?? 0),
      },
      {
        label: bi("13. Recoverable tax", "13. الضريبة القابلة للاسترداد"),
        value: money(n(ret, "box13RecoverableTax") ?? 0),
      },
    ],
    {
      label:
        net >= 0
          ? bi("14. Payable", "14. المستحق الدفع")
          : bi("14. Refundable", "14. المستحق الاسترداد"),
      value: money(Math.abs(net)),
    }
  );
  return ledger.finish();
}
