// Report catalogue: core vs "More reports" split (T-803).
import type { ReportViewerGroup, ReportViewerOption } from "./reportWorkspace";

/** localStorage key that remembers whether "More reports" was left open (explicit choice beats the role default). */
export const MORE_REPORTS_STORAGE_KEY = "muhasib.reports.moreReportsOpen";

/** Case-insensitive match on a report's name and description; an empty query matches all. */
function matchesQuery(option: ReportViewerOption, query: string): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  return `${option.label} ${option.description}`.toLowerCase().includes(q);
}

/**
 * Splits the catalogue into the everyday (core) groups and the "More reports" groups, keeping
 * order and dropping empty groups. A search query filters both sides. When no option carries the
 * core flag the whole catalogue stays in the default view, so nothing is ever hidden by accident.
 */
export function partitionCatalogueGroups(
  groups: ReportViewerGroup[],
  query = ""
): { core: ReportViewerGroup[]; more: ReportViewerGroup[] } {
  const filtered = groups
    .map((g) => ({ ...g, options: g.options.filter((o) => matchesQuery(o, query)) }))
    .filter((g) => g.options.length > 0);
  const anyCore = groups.some((g) => g.options.some((o) => o.core === true));
  if (!anyCore) return { core: filtered, more: [] };
  const take = (wantCore: boolean) =>
    filtered
      .map((g) => ({ ...g, options: g.options.filter((o) => (o.core === true) === wantCore) }))
      .filter((g) => g.options.length > 0);
  return { core: take(true), more: take(false) };
}
