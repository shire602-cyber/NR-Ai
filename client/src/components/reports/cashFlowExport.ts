// i18n-ignore-file: workbook cell content generated for download (sheet headers and row labels), not UI copy.
import type { ExportData } from "@/lib/export";
import { currentExportLocale } from "@/lib/export-localize";

export interface CashFlowAccountBreakdown {
  accountId: string;
  accountCode: string;
  accountName: string;
  accountNameAr?: string | null;
  amount: number;
}

export interface CashFlowNonCashTransaction {
  entryId: string;
  entryNumber: string | null;
  date: string;
  memo: string | null;
  amount: number;
}

export interface CashFlowData {
  startDate: string;
  endDate: string;
  reportCurrency?: string;
  operating: { total: number; breakdown: CashFlowAccountBreakdown[] };
  investing: { total: number; breakdown: CashFlowAccountBreakdown[] };
  financing: { total: number; breakdown: CashFlowAccountBreakdown[] };
  /** A3 (C5): effect of exchange-rate changes on cash (IAS 7.28). */
  fxEffect?: { total: number; breakdown: CashFlowAccountBreakdown[] };
  /** B2 (NC2): investing / financing transactions that used no cash (IAS 7.43). */
  nonCashTransactions?: CashFlowNonCashTransaction[];
  netCashChange: number;
  openingCash?: number;
  closingCash?: number;
  cashProof?: { isBalanced: boolean; difference: number };
}

const NET_INCOME_ACCOUNT_ID = "net-income";

function isZeroNetIncomeLine(line: CashFlowAccountBreakdown): boolean {
  return line.accountId === NET_INCOME_ACCOUNT_ID && line.amount === 0;
}

/** True when a loaded Cash Flow statement has no activity, balances, non-cash rows or proof warning. */
export function isCashFlowEmpty(data: CashFlowData): boolean {
  return (
    data.operating.breakdown.every(isZeroNetIncomeLine) &&
    data.investing.breakdown.length === 0 &&
    data.financing.breakdown.length === 0 &&
    (data.fxEffect?.breakdown.length ?? 0) === 0 &&
    (data.fxEffect?.total ?? 0) === 0 &&
    (data.nonCashTransactions?.length ?? 0) === 0 &&
    data.operating.total === 0 &&
    data.investing.total === 0 &&
    data.financing.total === 0 &&
    data.netCashChange === 0 &&
    (data.openingCash ?? 0) === 0 &&
    (data.closingCash ?? 0) === 0 &&
    data.cashProof?.isBalanced !== false
  );
}

export function prepareCashFlowExport(data: CashFlowData, currency: string): ExportData[] {
  const detailRows = [
    ...data.operating.breakdown.map((item) => ({ activity: "Operating", ...item })),
    ...data.investing.breakdown.map((item) => ({ activity: "Investing", ...item })),
    ...data.financing.breakdown.map((item) => ({ activity: "Financing", ...item })),
  ];

  return [
    {
      sheetName: "Cash Flow Statement",
      columns: [
        { header: "Metric", key: "metric", width: 34 },
        { header: `Amount (${currency})`, key: "amount", width: 18 },
      ],
      rows: [
        { metric: "Period start", amount: data.startDate },
        { metric: "Period end", amount: data.endDate },
        { metric: "Opening cash", amount: data.openingCash ?? "" },
        { metric: "Net operating cash flow", amount: data.operating.total.toFixed(2) },
        { metric: "Net investing cash flow", amount: data.investing.total.toFixed(2) },
        { metric: "Net financing cash flow", amount: data.financing.total.toFixed(2) },
        {
          metric: "Effect of exchange-rate changes on cash",
          amount: (data.fxEffect?.total ?? 0).toFixed(2),
        },
        { metric: "Net cash change", amount: data.netCashChange.toFixed(2) },
        { metric: "Closing cash", amount: data.closingCash ?? "" },
      ],
    },
    {
      sheetName: "Cash Flow Detail",
      columns: [
        { header: "Activity", key: "activity", width: 16 },
        { header: "Code", key: "accountCode", width: 12 },
        { header: "Account", key: "accountName", width: 34 },
        { header: `Amount (${currency})`, key: "amount", width: 18 },
      ],
      rows: detailRows.map((row) => ({
        activity: row.activity,
        accountCode: row.accountCode || "",
        accountName: (currentExportLocale() === "ar" && row.accountNameAr) || row.accountName || "",
        amount: row.amount.toFixed(2),
      })),
    },
  ];
}
