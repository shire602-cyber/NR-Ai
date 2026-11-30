/**
 * Firm receivables in AED. The open and overdue balances come from the settlement rule
 * (`server/reporting/firm-receivables.ts`) in each company's base currency; a company whose
 * base currency is not AED is converted with `fx.convert` using that company's own rates.
 */
import { resolve } from "../../platform/service-registry";
import { paidRevenueByCompany, receivablesByCompany } from "../../reporting/firm-receivables";
import {
  invoiceTotalsByCompany,
  receiptTotalsByCompany,
  type CompanyWindowTotal,
  type TotalsWindow,
} from "../../reporting/firm-window-totals";
import { DomainError } from "../../errors";
import type { FxConvert } from "../fx";

export interface CompanyReceivablesAed {
  companyId: string;
  /** AED, 2 dp; null when the base currency has no rate to AED (unknown, never 0). */
  open: number | null;
  overdue: number | null;
  openCount: number;
  overdueCount: number;
}

async function toAedFils(
  r: { companyId: string; baseCurrency: string },
  fils: number
): Promise<number | null> {
  if (fils === 0 || r.baseCurrency === "AED") return fils;
  try {
    const c = await resolve<FxConvert>("fx.convert")(r.companyId, fils, r.baseCurrency, "AED");
    return c.convertedFils;
  } catch (err) {
    // Only a missing rate makes the figure unknown; any other failure is a real error.
    if (!(err instanceof DomainError) || err.code !== "NO_EXCHANGE_RATE") throw err;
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

/**
 * Firm total in AED. A company with an unknown AED figure stays out of the total and is counted
 * in `unknownCount`, so a screen can say the total is partial.
 */
export function sumReceivables(map: Map<string, CompanyReceivablesAed>) {
  let open = 0;
  let overdue = 0;
  let unknownCount = 0;
  for (const r of map.values()) {
    if (r.open === null || r.overdue === null) unknownCount += 1;
    if (r.open !== null) open += Math.round(r.open * 100);
    if (r.overdue !== null) overdue += Math.round(r.overdue * 100);
  }
  return { open: open / 100, overdue: overdue / 100, unknownCount };
}

/**
 * Paid revenue per company in AED (2 dp). A company whose base currency has no rate to AED gets
 * null (unknown, never 0 and never a foreign amount); a company with no paid invoices is absent.
 */
export async function firmRevenueAed(companyIds: string[]): Promise<Map<string, number | null>> {
  const raw = await paidRevenueByCompany(companyIds);
  const out = new Map<string, number | null>();
  for (const r of raw.values()) {
    const fils = await toAedFils(r, r.paidFils);
    out.set(r.companyId, fils === null ? null : fils / 100);
  }
  return out;
}

async function windowTotalsAed(
  raw: Map<string, CompanyWindowTotal>
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  for (const r of raw.values()) {
    const fils = await toAedFils(r, r.fils);
    out.set(r.companyId, fils === null ? null : fils / 100);
  }
  return out;
}

/**
 * Invoice revenue per company inside a date window, in AED (2 dp). `paid` = status 'paid' (fully
 * settled), `billed` = every non-void invoice. Null when the company's base currency has no rate
 * to AED (unknown, never 0 and never a foreign amount); a company with none is absent (0).
 */
export async function firmWindowRevenueAed(
  companyIds: string[],
  window: TotalsWindow,
  basis: "paid" | "billed"
): Promise<Map<string, number | null>> {
  return windowTotalsAed(await invoiceTotalsByCompany(companyIds, window, basis));
}

/** Receipt expenses (amount plus VAT) per company inside a date window, in AED; null = no rate. */
export async function firmWindowExpensesAed(
  companyIds: string[],
  window: TotalsWindow
): Promise<Map<string, number | null>> {
  return windowTotalsAed(await receiptTotalsByCompany(companyIds, window));
}

/** Firm revenue total in AED; clients with an unknown figure are counted, not added. */
export function sumRevenue(map: Map<string, number | null>) {
  let fils = 0;
  let unknownCount = 0;
  for (const v of map.values()) {
    if (v === null) unknownCount += 1;
    else fils += Math.round(v * 100);
  }
  return { total: fils / 100, unknownCount };
}
