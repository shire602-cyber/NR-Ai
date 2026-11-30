/**
 * Firm receivables in AED. The open and overdue balances come from the settlement rule
 * (`server/reporting/firm-receivables.ts`) in each company's base currency; a company whose
 * base currency is not AED is converted with `fx.convert` using that company's own rates.
 */
import { resolve } from "../../platform/service-registry";
import {
  receivablesByCompany,
  revenueByCompany,
  type RevenueRange,
} from "../../reporting/firm-receivables";
import {
  receiptTotalsByCompany,
  type CompanyWindowTotal,
  type TotalsWindow,
} from "../../reporting/firm-window-totals";
import { DomainError } from "../../errors";
import { createLogger } from "../../config/logger";
import type { FxConvert } from "../fx";

const logger = createLogger("firm-receivables");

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
  fils: number,
  warned: Set<string> = new Set()
): Promise<number | null> {
  if (fils === 0 || r.baseCurrency === "AED") return fils;
  try {
    const c = await resolve<FxConvert>("fx.convert")(r.companyId, fils, r.baseCurrency, "AED");
    return c.convertedFils;
  } catch (err) {
    // Only a missing rate or a legacy invalid base currency makes the figure unknown; any other
    // failure is a real error.
    if (
      !(err instanceof DomainError) ||
      (err.code !== "NO_EXCHANGE_RATE" && err.code !== "INVALID_CURRENCY")
    )
      throw err;
    if (err.code === "INVALID_CURRENCY" && !warned.has(r.companyId)) {
      // Once per company per set: a caller that passes one `warned` set to several figures in a
      // request gets one warning per company; each function otherwise uses its own set.
      warned.add(r.companyId);
      // One legacy client with a bad currency code must not break the whole firm list.
      logger.warn(
        { companyId: r.companyId, baseCurrency: r.baseCurrency },
        "Firm A/R figure unknown: company base currency is not a valid ISO code"
      );
    }
    // No usable rate for this company: the AED figure is unknown (null), not 0 and not a foreign amount.
    return null;
  }
}

export async function firmReceivablesAed(
  companyIds: string[],
  warned: Set<string> = new Set()
): Promise<Map<string, CompanyReceivablesAed>> {
  const raw = await receivablesByCompany(companyIds);
  const out = new Map<string, CompanyReceivablesAed>();
  for (const r of raw.values()) {
    const [open, overdue] = await Promise.all([
      toAedFils(r, r.openFils, warned),
      toAedFils(r, r.overdueFils, warned),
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
 * in `unknownOpenCount` / `unknownOverdueCount` (separately, so each total says it is partial
 * only when its own figure is missing).
 */
export function sumReceivables(map: Map<string, CompanyReceivablesAed>) {
  let open = 0;
  let overdue = 0;
  let unknownOpenCount = 0;
  let unknownOverdueCount = 0;
  for (const r of map.values()) {
    if (r.open === null) unknownOpenCount += 1;
    else open += Math.round(r.open * 100);
    if (r.overdue === null) unknownOverdueCount += 1;
    else overdue += Math.round(r.overdue * 100);
  }
  return { open: open / 100, overdue: overdue / 100, unknownOpenCount, unknownOverdueCount };
}

/**
 * Revenue per company in AED (2 dp): the GL revenue section (ex-VAT, net of credit notes, closing
 * entries excluded; `revenueByCompany`) for the journal-date range, converted with the company's
 * own `fx.convert` rates. A company whose base currency has no rate to AED gets null (unknown,
 * never 0 and never a foreign amount); a company with no revenue postings is absent (0).
 * Note: a period's revenue is converted at the latest rate (`fx.convert`), not each posting's own
 * booking rate, so a past period restates when rates move. Deliberate; do not change here.
 */
export async function firmRevenueAed(
  companyIds: string[],
  range: RevenueRange = {},
  warned: Set<string> = new Set()
): Promise<Map<string, number | null>> {
  const raw = await revenueByCompany(companyIds, range);
  const out = new Map<string, number | null>();
  for (const r of raw.values()) {
    const fils = await toAedFils(r, r.revenueFils, warned);
    out.set(r.companyId, fils === null ? null : fils / 100);
  }
  return out;
}

async function windowTotalsAed(
  raw: Map<string, CompanyWindowTotal>
): Promise<Map<string, number | null>> {
  const out = new Map<string, number | null>();
  const warned = new Set<string>();
  for (const r of raw.values()) {
    // A foreign receipt with no booking rate is stored at rate 1: unknown, never its face value.
    const fils = r.unresolvedCount > 0 ? null : await toAedFils(r, r.fils, warned);
    out.set(r.companyId, fils === null ? null : fils / 100);
  }
  return out;
}

/** Receipt expenses (ex-VAT, like revenue) per company inside a date window, in AED; null = no rate. */
export async function firmWindowExpensesAed(
  companyIds: string[],
  window: TotalsWindow
): Promise<Map<string, number | null>> {
  return windowTotalsAed(await receiptTotalsByCompany(companyIds, window));
}

/**
 * Firm revenue total in AED; clients with an unknown figure are counted, not added. `total` is
 * null only when every client with revenue is unknown (nothing known to total).
 */
export function sumRevenue(map: Map<string, number | null>) {
  let fils = 0;
  let known = 0;
  let unknownCount = 0;
  for (const v of map.values()) {
    if (v === null) unknownCount += 1;
    else {
      known += 1;
      fils += Math.round(v * 100);
    }
  }
  return { total: known === 0 && unknownCount > 0 ? null : fils / 100, unknownCount };
}
