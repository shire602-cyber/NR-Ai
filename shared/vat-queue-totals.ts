/**
 * Totals for the firm bulk VAT queue (T-068, T-085). Per-client positions are never netted: payable
 * and refunds are separate totals. A VAT group's return is counted once: the representative's row
 * (groupRepresentative, computed by the engine as the whole group) is summed, and every other
 * member's row (standalone figures, intra-group supplies counted) is kept out. A row whose period
 * a group return's frozen scope covers (filedByGroup set, also for a company that has since left
 * the group) is kept out the same way, and so is a row only partly covered by a group return
 * (partialGroupCoverage: its standalone figure would count the covered months twice); both count
 * under groupExcluded; so do both rows of a contradictory double filing (doubleFiling, T-098). A row whose figure could not be computed (null) is never summed and is
 * always counted under leftOut.
 */
export interface VatQueueTotalsRow {
  vatPayable: number | null;
  vatGroupMember?: boolean;
  /** The representative's row, computed as the whole group: summed once. */
  groupRepresentative?: boolean;
  /** Only part of the period is carried by a group return: kept out. */
  partialGroupCoverage?: boolean;
  /**
   * T-098: the company's own closed return and an authorised group return cover the same days.
   * Both rows of the contradiction are kept out (counting one side would pick it silently).
   */
  doubleFiling?: boolean;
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
    else if (
      e.filedByGroup ||
      e.partialGroupCoverage ||
      e.doubleFiling ||
      (e.vatGroupMember && !e.groupRepresentative)
    ) {
      groupExcluded += 1;
    } else if (e.vatPayable > 0) payableFils += Math.round(e.vatPayable * 100);
    else if (e.vatPayable < 0) refundFils += Math.round(-e.vatPayable * 100);
  }
  return {
    totalVatPayable: payableFils / 100,
    totalVatRefund: refundFils / 100,
    leftOut,
    groupExcluded,
  };
}
