import type { QueryClient } from "@tanstack/react-query";

/** Figure screens whose cached reads show ledger or ledger-derived numbers. */
const COMPANY_FIGURE_SEGMENTS: readonly string[] = [
  "dashboard",
  "reports",
  "journal",
  "journal-entries",
  "cashflow",
  "financial-statements",
  "compliance",
  "bills",
];

/** Figure key that is not under /api/companies (the cash-flow forecast screen). */
const FORECAST_HEAD = "cashflow-forecast";

function firstPathSegment(value: string): string {
  return value.split(/[/?]/, 1)[0];
}

/**
 * Marks cached dashboard, report, journal and cash-flow figure queries for a company stale
 * so active views refetch and inactive ones reload when opened.
 * Called after a save that posts to the ledger, only for the company the save was sent to.
 */
export function markCompanyFiguresStale(client: QueryClient, companyId: string): void {
  if (!companyId) return;
  const companyPrefix = `/api/companies/${companyId}/`;
  const reportsPrefix = `/api/reports/${companyId}/`;

  void client.invalidateQueries({
    predicate: ({ queryKey }) => {
      const head = queryKey[0];
      if (typeof head !== "string") return false;

      if (head === "/api/companies") {
        if (queryKey[1] !== companyId || typeof queryKey[2] !== "string") return false;
        return COMPANY_FIGURE_SEGMENTS.includes(firstPathSegment(queryKey[2]));
      }

      if (head === FORECAST_HEAD) {
        return queryKey[1] === companyId;
      }

      // Report screens key as [<reports root>, companyId, ...] and the real routes are
      // <reports root>/:companyId/..., so compare through the full prefix.
      if (reportsPrefix === `${head}/${companyId}/`) {
        return queryKey[1] === companyId;
      }

      if (head.startsWith(companyPrefix)) {
        const rest = head.slice(companyPrefix.length);
        return COMPANY_FIGURE_SEGMENTS.includes(firstPathSegment(rest));
      }

      if (head.startsWith(reportsPrefix)) {
        return true;
      }

      return false;
    },
  });
}
