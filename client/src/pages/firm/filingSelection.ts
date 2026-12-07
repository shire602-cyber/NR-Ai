/**
 * The filing tab shows a loaded pack for one selection (client, filing type, period). When the
 * selection changes the pack must be dropped, and a pack that arrives for an older selection must
 * not be shown, because "Record filing" posts the current selection.
 */
export interface FilingSelection {
  companyId: string;
  filingType: string;
  periodStart: string;
  periodEnd: string;
}

export function filingSelectionKey(s: FilingSelection): string {
  return JSON.stringify([s.companyId, s.filingType, s.periodStart, s.periodEnd]);
}

export function isCurrentSelection(requested: FilingSelection, current: FilingSelection): boolean {
  return filingSelectionKey(requested) === filingSelectionKey(current);
}

/** The pack to show after a load response: the response if it is for the current selection. */
export function packAfterLoad<P>(
  res: P,
  requested: FilingSelection,
  current: FilingSelection
): P | null {
  return isCurrentSelection(requested, current) ? res : null;
}
