// Balance sheet prior-year-end comparison: one merge of current and prior lines by account code,
// shared by the Reports balance sheet tab and its XLSX / Google Sheets exports.

export type BalanceSheetLine = {
  accountCode?: string;
  accountName?: string | null;
  accountNameAr?: string | null;
  amount?: number;
};

export type BalanceSheetMergedRow<L extends BalanceSheetLine = BalanceSheetLine> = {
  item: L;
  amount: number;
  priorAmount: number;
};

/** Current lines plus any account that only exists in the prior snapshot, by account code. */
export function mergeBalanceSheetRows<L extends BalanceSheetLine>(
  items: readonly L[],
  priorItems: readonly L[] | undefined
): BalanceSheetMergedRow<L>[] {
  const priorByCode = new Map((priorItems ?? []).map((p) => [p.accountCode ?? "", p.amount ?? 0]));
  const rows = items.map((item) => ({
    item,
    amount: item.amount ?? 0,
    priorAmount: priorByCode.get(item.accountCode ?? "") ?? 0,
  }));
  const seen = new Set(items.map((i) => i.accountCode ?? ""));
  for (const p of priorItems ?? []) {
    if (!seen.has(p.accountCode ?? ""))
      rows.push({ item: p, amount: 0, priorAmount: p.amount ?? 0 });
  }
  return rows;
}

/** Current then non-current lines of one kernel section, or undefined when there is no prior. */
export function priorSectionLines<L extends BalanceSheetLine>(
  parts: { current: { lines: L[] }; nonCurrent: { lines: L[] } } | undefined
): L[] | undefined {
  return parts ? [...parts.current.lines, ...parts.nonCurrent.lines] : undefined;
}
