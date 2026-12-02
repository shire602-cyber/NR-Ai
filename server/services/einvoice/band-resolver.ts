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
      WHERE company_id = $1 AND status IN ('computed', 'reviewed', 'filed', 'paid', 'amended')
        AND total_revenue > 0
      ORDER BY tax_period_end DESC, amendment_number DESC LIMIT 1`,
    [companyId]
  );
  return r.rows[0] ? Number(r.rows[0].total_revenue) : null;
}

/**
 * einvoicingScope() from the STORED band and override only (so `mandatory`, `goLiveDate` and
 * `daysToGoLive` agree with einvoiceMandateApplies, reporting and readiness). A band derived from
 * the CT profile or CT revenue is only a suggestion: it is returned as `suggestedBand`, never
 * as `band`, and never makes the company mandatory.
 */
export async function resolvedEinvoicingScope(company: {
  id: string;
  einvoiceScope?: unknown;
  einvoiceTurnoverBand?: unknown;
  einvoiceGoLiveDate?: unknown;
}): Promise<ScopeStatus & { suggestedBand: TurnoverBand | null; bandSource: BandSource }> {
  const status = einvoicingScope({
    einvoiceScope: (company.einvoiceScope as string | null) ?? null,
    einvoiceTurnoverBand: (company.einvoiceTurnoverBand as string | null) ?? null,
    einvoiceGoLiveDate: (company.einvoiceGoLiveDate as string | Date | null) ?? null,
  });
  if (status.band) return { ...status, suggestedBand: null, bandSource: "stored" };
  const derived = await resolveEinvoicingBand(company.id);
  return { ...status, suggestedBand: derived.band, bandSource: derived.source };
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
