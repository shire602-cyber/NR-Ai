/**
 * One rule for "which e-invoicing turnover band is this company in", shared by the compliance
 * calendar and the e-invoicing settings/scope screen (T-238). scope.ts stays pure; this reads the
 * stored band, the CT profile and the latest CT return.
 *
 * Order: the stored companies.einvoice_turnover_band, then the CT profile revenue band
 * (ge_50m = large, lt_50m = standard), then the latest CT return revenue, else unset.
 * Government only ever comes from the stored band.
 */
import { pool } from "../../db";
import { getCtProfile } from "../corporate-tax/repository";
import { bandForRevenue, einvoicingScope, type ScopeStatus, type TurnoverBand } from "./scope";

export type BandSource = "stored" | "ct_profile" | "ct_revenue" | "unset";
export interface ResolvedBand {
  band: TurnoverBand | null;
  source: BandSource;
}

const BANDS: readonly string[] = ["large", "standard", "government"];

/** Pure core of the rule. `ctRevenue` is null when the company has no CT return. */
export function pickEinvoicingBand(input: {
  storedBand?: string | null;
  ctProfileBand?: string | null;
  ctRevenue?: number | null;
}): ResolvedBand {
  if (input.storedBand && BANDS.includes(input.storedBand)) {
    return { band: input.storedBand as TurnoverBand, source: "stored" };
  }
  if (input.ctProfileBand === "ge_50m") return { band: "large", source: "ct_profile" };
  if (input.ctProfileBand === "lt_50m") return { band: "standard", source: "ct_profile" };
  if (input.ctRevenue !== null && input.ctRevenue !== undefined) {
    return { band: bandForRevenue(input.ctRevenue), source: "ct_revenue" };
  }
  return { band: null, source: "unset" };
}

export async function latestCtRevenue(companyId: string): Promise<number | null> {
  const r = await pool.query(
    `SELECT total_revenue FROM corporate_tax_returns
      WHERE company_id = $1 AND status <> 'void' ORDER BY tax_period_end DESC LIMIT 1`,
    [companyId]
  );
  return r.rows[0] ? Number(r.rows[0].total_revenue) || 0 : null;
}

/** einvoicingScope() for a company using the shared band rule; adds where the band came from. */
export async function resolvedEinvoicingScope(company: {
  id: string;
  einvoiceScope?: unknown;
  einvoiceGoLiveDate?: unknown;
}): Promise<ScopeStatus & { bandSource: BandSource }> {
  const { band, source } = await resolveEinvoicingBand(company.id);
  const status = einvoicingScope({
    einvoiceScope: (company.einvoiceScope as string | null) ?? null,
    einvoiceTurnoverBand: band,
    einvoiceGoLiveDate: (company.einvoiceGoLiveDate as string | Date | null) ?? null,
  });
  return { ...status, bandSource: source };
}

export async function resolveEinvoicingBand(companyId: string): Promise<ResolvedBand> {
  const c = await pool.query(`SELECT einvoice_turnover_band FROM companies WHERE id = $1`, [
    companyId,
  ]);
  const storedBand: string | null = c.rows[0]?.einvoice_turnover_band ?? null;
  if (storedBand && BANDS.includes(storedBand)) return pickEinvoicingBand({ storedBand });
  const profile = await getCtProfile(companyId);
  if (profile.einvoicingRevenueBand) {
    return pickEinvoicingBand({ ctProfileBand: profile.einvoicingRevenueBand });
  }
  return pickEinvoicingBand({ ctRevenue: await latestCtRevenue(companyId) });
}
