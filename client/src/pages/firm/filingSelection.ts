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

/**
 * The pack to show: the loaded one only while the selection is still the one it was loaded for.
 * Any change of client, filing type or period hides it (and a late response for an older
 * selection is never shown).
 */
export function visiblePack<P>(
  loaded: { selection: FilingSelection; pack: P } | null,
  current: FilingSelection
): P | null {
  return loaded && isCurrentSelection(loaded.selection, current) ? loaded.pack : null;
}
