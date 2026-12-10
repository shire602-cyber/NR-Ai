// One trial-balance query key and URL, shared by the Reports page and BooksStatusStrip (T-1035)
// so both hit the same react-query cache entry (and one request) when the params match.
export function trialBalanceQueryKey(companyId: string | null | undefined, params: string) {
  return ["/api/companies", companyId, "reports", "trial-balance", params] as const;
}

export function trialBalanceQueryPath(companyId: string | null | undefined, params: string) {
  return `/api/companies/${companyId}/reports/trial-balance${params}`;
}
