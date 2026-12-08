/** Minimal monthly trend point read by the dashboard profit figure. */
export interface ProfitTrendPoint {
  revenue?: number | string | null;
  expenses?: number | string | null;
  netProfit?: number | string | null;
}

/**
 * Profit for one trend point. The server's netProfit includes other income, which is not part of
 * revenue, so it wins; revenue - expenses is only a fallback when netProfit is absent.
 */
export function trendNetProfit(point: ProfitTrendPoint | null | undefined): number {
  const net = point?.netProfit;
  if (net !== undefined && net !== null) return Number(net);
  return Number(point?.revenue ?? 0) - Number(point?.expenses ?? 0);
}
