import { format } from "date-fns";

export interface LedgerRequestFilters {
  dateFrom?: Date;
  dateTo?: Date;
  /** Already normalised: empty when the search is blank. */
  search: string;
}

/**
 * Query string for GET /api/accounts/:id/ledger. A page view sends limit and offset only. The
 * export action sends `export=1`, the only request that makes the server read the full set (capped).
 */
export function buildLedgerParams(
  filters: LedgerRequestFilters,
  mode: { kind: "page"; page: number; perPage: number } | { kind: "export" }
): URLSearchParams {
  const params = new URLSearchParams();
  if (filters.dateFrom) params.set("dateStart", format(filters.dateFrom, "yyyy-MM-dd"));
  if (filters.dateTo) params.set("dateEnd", format(filters.dateTo, "yyyy-MM-dd"));
  if (filters.search) params.set("search", filters.search);
  if (mode.kind === "export") {
    params.set("export", "1");
    params.set("limit", "1");
  } else {
    params.set("limit", String(mode.perPage));
    params.set("offset", String((mode.page - 1) * mode.perPage));
  }
  return params;
}
