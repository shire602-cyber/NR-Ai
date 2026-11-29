/**
 * Totals for the firm bulk VAT queue (T-068). Per-client positions are never netted: payable and
 * refunds are separate totals. VAT group members show standalone figures (intra-group supplies
 * counted) and are kept out of both totals (the group return is filed on the representative). A row
 * whose period a group return's frozen scope covers (filedByGroup set, also for a company that has
 * since left the group) is kept out the same way, so its standalone figure is never summed. A row
 * whose figure could not be computed (null, group member or not) is never summed and is always
 * counted under leftOut.
 */
export interface VatQueueTotalsRow {
  vatPayable: number | null;
  vatGroupMember?: boolean;
  /** Set when a group return carries this row's period (T-087). */
  filedByGroup?: object | null;
}

export interface VatQueueTotals {
  totalVatPayable: number;
  totalVatRefund: number;
  leftOut: number;
  groupExcluded: number;
}

export function summariseVatQueue(rows: readonly VatQueueTotalsRow[]): VatQueueTotals {
  let payableFils = 0;
  let refundFils = 0;
  let leftOut = 0;
  let groupExcluded = 0;
  for (const e of rows) {
    if (e.vatPayable === null) leftOut += 1;
    else if (e.vatGroupMember || e.filedByGroup) groupExcluded += 1;
    else if (e.vatPayable > 0) payableFils += Math.round(e.vatPayable * 100);
    else if (e.vatPayable < 0) refundFils += Math.round(-e.vatPayable * 100);
  }
  return {
    totalVatPayable: payableFils / 100,
    totalVatRefund: refundFils / 100,
    leftOut,
    groupExcluded,
  };
}
