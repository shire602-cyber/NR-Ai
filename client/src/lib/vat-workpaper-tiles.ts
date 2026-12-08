/**
 * T-694: the Output / Input VAT tiles on the VAT workpaper screens must subtract to the net
 * payable (Box 14 = Box 12 - Box 13). Box 12 includes Box 8 adjustments and Box 13 includes the
 * import-VAT recovery, so the tiles read Box 12 and Box 13, not the Box 8 / Box 11 VAT-only totals.
 * An older snapshot without Box 12/13 falls back to the Box 8 / Box 11 figures.
 */
export type VatWorkpaperTotals = Record<string, number | string | null | undefined>;

export function vatWorkpaperTiles(totals: VatWorkpaperTotals): {
  outputVat: number;
  inputVat: number;
  payableVat: number;
} {
  return {
    outputVat: Number(totals.box12TotalDueTax ?? totals.box8TotalVat ?? 0),
    inputVat: Number(totals.box13RecoverableTax ?? totals.box11TotalVat ?? 0),
    payableVat: Number(totals.box14PayableTax ?? 0),
  };
}
