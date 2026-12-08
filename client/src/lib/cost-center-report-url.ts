/**
 * URL and query key for one cost centre's P&L card. The default query function joins the key into
 * the request URL, so the key is the URL itself: with a valid period both dates are part of it (the
 * server reads startDate/endDate on this route), so the card refetches when the period changes and
 * matches the table beside it. With an invalid period the dates are left out (the card is not
 * fetched with a half-formed range). Figures still come from the server.
 */
export interface CostCenterReportPeriod {
  startDate?: string | null;
  endDate?: string | null;
}

export function costCenterReportRequest(
  companyId: string | null | undefined,
  costCenterId: string | null | undefined,
  period: CostCenterReportPeriod,
  periodValid: boolean
): { url: string; queryKey: [string] } {
  const base = `/api/companies/${companyId}/cost-centers/${costCenterId}/report`;
  const url =
    periodValid && period.startDate && period.endDate
      ? `${base}?startDate=${encodeURIComponent(period.startDate)}&endDate=${encodeURIComponent(period.endDate)}`
      : base;
  return { url, queryKey: [url] };
}
