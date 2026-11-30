/**
 * Firm receivables in AED. The open and overdue balances come from the settlement rule
 * (`server/reporting/firm-receivables.ts`) in each company's base currency; a company whose
 * base currency is not AED is converted with `fx.convert` using that company's own rates.
 */
import { resolve } from "../../platform/service-registry";
import { receivablesByCompany, type CompanyReceivables } from "../../reporting/firm-receivables";
import type { FxConvert } from "../fx";

export interface CompanyReceivablesAed {
  companyId: string;
  /** AED, 2 dp; null when the base currency has no rate to AED (unknown, never 0). */
  open: number | null;
  overdue: number | null;
  openCount: number;
  overdueCount: number;
}

async function toAedFils(r: CompanyReceivables, fils: number): Promise<number | null> {
  if (fils === 0 || r.baseCurrency === "AED") return fils;
  try {
    const c = await resolve<FxConvert>("fx.convert")(r.companyId, fils, r.baseCurrency, "AED");
    return c.convertedFils;
  } catch {
    // No rate for this company: the AED figure is unknown (null), not 0 and not a foreign amount.
    return null;
  }
}

export async function firmReceivablesAed(
  companyIds: string[]
): Promise<Map<string, CompanyReceivablesAed>> {
  const raw = await receivablesByCompany(companyIds);
  const out = new Map<string, CompanyReceivablesAed>();
  for (const r of raw.values()) {
    const [open, overdue] = await Promise.all([
      toAedFils(r, r.openFils),
      toAedFils(r, r.overdueFils),
    ]);
    out.set(r.companyId, {
      companyId: r.companyId,
      open: open === null ? null : open / 100,
      overdue: overdue === null ? null : overdue / 100,
      openCount: r.openCount,
      overdueCount: r.overdueCount,
    });
  }
  return out;
}

export function sumReceivables(map: Map<string, CompanyReceivablesAed>) {
  let open = 0;
  let overdue = 0;
  for (const r of map.values()) {
    // A company with an unknown AED figure stays out of the total.
    if (r.open !== null) open += Math.round(r.open * 100);
    if (r.overdue !== null) overdue += Math.round(r.overdue * 100);
  }
  return { open: open / 100, overdue: overdue / 100 };
}
