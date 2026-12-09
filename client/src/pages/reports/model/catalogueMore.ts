// Report catalogue: core vs "More reports" split (T-803).
import type { ReportViewerGroup } from "./reportWorkspace";

/** localStorage key that remembers whether "More reports" was left open (explicit choice beats the role default). */
export const MORE_REPORTS_STORAGE_KEY = "muhasib.reports.moreReportsOpen";

/**
 * Splits the catalogue into the everyday (core) groups and the "More reports" groups, keeping
 * order and dropping empty groups. When no option carries the
 * core flag the whole catalogue stays in the default view, so nothing is ever hidden by accident.
 */
export function partitionCatalogueGroups(groups: ReportViewerGroup[]): {
  core: ReportViewerGroup[];
  more: ReportViewerGroup[];
} {
  const filtered = groups.filter((g) => g.options.length > 0);
  const anyCore = groups.some((g) => g.options.some((o) => o.core === true));
  if (!anyCore) return { core: filtered, more: [] };
  const take = (wantCore: boolean) =>
    filtered
      .map((g) => ({ ...g, options: g.options.filter((o) => (o.core === true) === wantCore) }))
      .filter((g) => g.options.length > 0);
  return { core: take(true), more: take(false) };
}
