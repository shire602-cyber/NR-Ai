// T-692: the one place Reports tabs read the company base currency. The server `*Aed` report
// figures are base-currency amounts, so tabs label them with this, never a hard-coded "AED".
// AED stays the fallback only while no company currency is known.
import { useReportsPageContext } from "./context";

export const REPORT_FALLBACK_CURRENCY = "AED";

export function reportBaseCurrency(
  company: { baseCurrency?: string | null } | null | undefined
): string {
  return company?.baseCurrency?.trim() || REPORT_FALLBACK_CURRENCY;
}

export function useReportBaseCurrency(): string {
  return reportBaseCurrency(useReportsPageContext().selectedCompany);
}
