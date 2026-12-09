/**
 * Generated compliance obligations (W4-A: R08-03, R08-21, R13-34).
 *
 * For each company this generates the UAE filing calendar for a year and
 * stores it in compliance_calendar (source = 'generated', unique
 * obligation_key per company):
 *
 *   - VAT returns by stagger and frequency, due 28 days after period end
 *   - corporate tax returns, due 9 months after fiscal year end (month-end clamp)
 *   - corporate tax registration (one-off, FTA Decision 3/2024)
 *   - UBO register confirmation (annual, at licence renewal)
 *   - trade-licence renewal (date from the CT / compliance profile)
 *   - excise returns (monthly, 15 days) when excise-registered
 *   - e-invoicing milestones (MD 243/2025, MD 244/2025)
 *   - payroll / WPS salary transfer (monthly) when the company has employees
 *
 * ESR obligations are NOT generated: Cabinet Decision 98/2024 removed ESR
 * for financial years starting after 31 Dec 2022 (docs/corporate-tax-rules.md).
 *
 * Status of VAT and CT rows derives from the actual return state and rolls
 * forward to the next period; other rows can be completed manually.
 * The daily job `compliance.deadlineScan` regenerates the current and next
 * year and emits `compliance.deadline_due` at 30/14/7/1 days before the due
 * date. Service `compliance.listUpcoming` exposes upcoming rows to other
 * modules (dashboard, notifications).
 */
import { pool } from "../db";
import type { Queryable } from "./connectors/pq";
import { describeLegalSource, type CopyDescriptor } from "@shared/server-copy";
import { isVatRegistered as sharedIsVatRegistered } from "@shared/vat-registration";
import { createLogger } from "../config/logger";
import { emitDomainEvent } from "../platform/domain-events";
import { has, provide } from "../platform/service-registry";
import { listJobs, registerJob } from "../platform/job-registry";
import {
  addMonthsClamped,
  ctPeriodsDueInYear,
  daysBetween,
  exciseFilingDeadline,
  lastDayOfMonth,
  monthlyPeriodsDueInYear,
  normalizeVatFrequency,
  uaeToday,
  vatFilingDeadline,
  vatPeriodsDueInYear,
  addDays,
  type IsoDate,
  type TaxPeriod,
} from "./corporate-tax/deadlines";
import { getCtProfile } from "./corporate-tax/repository";
import { EINVOICE_TIMELINE, einvoicingScope, type TurnoverBand } from "./einvoice/scope";
import { resolveEinvoicingBand, type BandSource } from "./einvoice/band-resolver";

const log = createLogger("compliance-obligations");

export const OBLIGATION_TYPES = [
  "vat_return",
  "corporate_tax_return",
  "ct_registration",
  "ubo_confirmation",
  "trade_licence_renewal",
  "excise_return",
  "einvoicing_milestone",
  "wps_payroll",
] as const;
export type ObligationType = (typeof OBLIGATION_TYPES)[number];

/** Obligation types whose status is derived from return state (not editable). */
export const DERIVED_STATUS_TYPES: readonly ObligationType[] = [
  "vat_return",
  "corporate_tax_return",
  "ct_registration",
];

/** Map to the legacy compliance_calendar.event_type vocabulary. */
const EVENT_TYPE: Record<ObligationType, string> = {
  vat_return: "vat_filing",
  corporate_tax_return: "corporate_tax_filing",
  ct_registration: "other",
  ubo_confirmation: "other",
  trade_licence_renewal: "trade_license_renewal",
  excise_return: "other",
  einvoicing_milestone: "other",
  wps_payroll: "other",
};

export const REMINDER_OFFSETS = [30, 14, 7, 1] as const;

export type ObligationStatus = "upcoming" | "completed" | "overdue" | "dismissed";

export interface ObligationSpec {
  key: string;
  type: ObligationType;
  title: string;
  titleAr: string;
  dueDate: IsoDate;
  periodStart?: IsoDate | null;
  periodEnd?: IsoDate | null;
  legalSource: string;
  /** Derived completion (VAT/CT returns, registration); null = not derivable. */
  completed?: boolean | null;
  relatedEntityId?: string | null;
  detail?: string;
}

interface CompanyFacts {
  id: string;
  name: string;
  trnVatNumber: string | null;
  vatFilingFrequency: string | null;
  taxRegistrationType: string | null;
  vatPeriodStartMonth: number;
  fiscalYearStartMonth: number;
  corporateTaxId: string | null;
  createdAt: IsoDate;
  /** VAT registration effective date (companies.tax_registration_date), when recorded. */
  taxRegistrationDate: IsoDate | null;
  /**
   * X5 (J1 D4): first day the books cover — the earliest of the company's creation and its
   * first posted journal / invoice. Returns for periods that ended before it were never this
   * company's to file here, so they are not shown as due or overdue.
   */
  booksStart: IsoDate;
  einvoiceScope: string | null;
  einvoiceGoLiveDate: IsoDate | null;
}

import { resolveNrClientVatPeriodStartMonth } from "./firm-clients.service";
import { companyIdsEligibleForNrTable } from "./firm/nr-vat-group-scope";
// E1: one rule for "does this period belong to the books", shared with the VAT Periods tab.
import {
  isFiledReturnStatus,
  loadVatApplicabilityFor,
  obligationsApplyFrom,
} from "./vat-applicability";
import type { ReturnLifecycle } from "./vat-autopilot.service";
export { obligationsApplyFrom };

async function loadCompanyFacts(companyId: string): Promise<CompanyFacts | null> {
  const r = await pool.query(
    `SELECT c.id, c.name, c.trn_vat_number, c.vat_filing_frequency, c.vat_period_start_month,
            c.fiscal_year_start_month, c.corporate_tax_id, c.created_at, c.company_type,
            c.einvoice_scope, c.einvoice_go_live_date::text AS einvoice_go_live_date,
            c.tax_registration_type
       FROM companies c WHERE c.id = $1`,
    [companyId]
  );
  const row = r.rows[0];
  if (!row) return null;
  const applicability = await loadVatApplicabilityFor(companyId);
  return {
    id: row.id,
    name: row.name,
    trnVatNumber: row.trn_vat_number ?? null,
    vatFilingFrequency: row.vat_filing_frequency ?? null,
    taxRegistrationType: row.tax_registration_type ?? null,
    // Same stagger the filing route and the VAT workspace use (NR group month for grouped clients).
    vatPeriodStartMonth: resolveNrClientVatPeriodStartMonth(
      row.name,
      Number(row.vat_period_start_month) || 1,
      row.company_type ?? null,
      (await companyIdsEligibleForNrTable([companyId])).has(companyId)
    ),
    fiscalYearStartMonth: Number(row.fiscal_year_start_month) || 1,
    corporateTaxId: row.corporate_tax_id ?? null,
    createdAt: uaeToday(new Date(row.created_at)),
    taxRegistrationDate: applicability?.taxRegistrationDate ?? null,
    booksStart: applicability?.booksStart ?? uaeToday(new Date(row.created_at)),
    einvoiceScope: row.einvoice_scope ?? null,
    einvoiceGoLiveDate: row.einvoice_go_live_date ? String(row.einvoice_go_live_date) : null,
  };
}

function isVatRegistered(c: CompanyFacts): boolean {
  // T-407: the shared rule first (a "Non-registered" company files no VAT return even with a
  // stored TRN or frequency); then the calendar's own nuance (needs a TRN or a frequency).
  if (!sharedIsVatRegistered(c)) return false;
  return Boolean((c.trnVatNumber ?? "").trim() || (c.vatFilingFrequency ?? "").trim());
}

/** FTA Decision 3/2024 registration deadline for a juridical person. */
export function ctRegistrationDeadline(incorporationDate: IsoDate): IsoDate {
  if (incorporationDate >= "2024-03-01") return addMonthsClamped(incorporationDate, 3);
  const month = Number(incorporationDate.slice(5, 7));
  const table: Record<number, IsoDate> = {
    1: "2024-05-31",
    2: "2024-05-31",
    3: "2024-06-30",
    4: "2024-06-30",
    5: "2024-07-31",
    6: "2024-08-31",
    7: "2024-09-30",
    8: "2024-10-31",
    9: "2024-10-31",
    10: "2024-11-30",
    11: "2024-11-30",
    12: "2024-12-31",
  };
  return table[month] ?? "2024-12-31";
}

interface ReturnStateRow {
  id: string;
  period_end: string;
  status: string;
  fta_reference_number?: string | null;
  /** CT only: some non-void row for this period is filed/paid/amended. */
  period_filed?: boolean;
}

async function vatReturnStates(companyId: string): Promise<Map<string, ReturnStateRow>> {
  const r = await pool.query(
    // vat_returns stores the period's calendar dates as UTC instants (period_end is
    // `YYYY-MM-DDT23:59:59.999Z`, vat-returns.service toEndTs), so the period's own date is the
    // UTC date part. Shifting by +4h first turned a 31 Mar period into 1 Apr, so a filed return
    // never matched its obligation (`vatPeriodsDueInYear` keys by the calendar period end).
    `SELECT id, (period_end::date)::text AS period_end, status, fta_reference_number
       FROM vat_returns WHERE company_id = $1 ORDER BY created_at`,
    [companyId]
  );
  const out = new Map<string, ReturnStateRow>();
  for (const row of r.rows as ReturnStateRow[]) {
    const prev = out.get(row.period_end);
    // Prefer a filed row over a draft for the same period.
    if (
      !prev ||
      isFiledReturnStatus(row.status, row.fta_reference_number) ||
      !isFiledReturnStatus(prev.status, prev.fta_reference_number)
    )
      out.set(row.period_end, row);
  }
  return out;
}

async function hasVatReturnRows(companyId: string): Promise<boolean> {
  const r = await pool.query(`SELECT 1 FROM vat_returns WHERE company_id = $1 LIMIT 1`, [
    companyId,
  ]);
  return r.rows.length > 0;
}

async function ctReturnStates(companyId: string): Promise<Map<string, ReturnStateRow>> {
  const r = await pool.query(
    `SELECT id, ((tax_period_end + interval '4 hours')::date)::text AS period_end, status
       FROM corporate_tax_returns WHERE company_id = $1 AND status <> 'void'
      ORDER BY amendment_number, created_at`,
    [companyId]
  );
  const out = new Map<string, ReturnStateRow>();
  // The latest row (highest amendment_number) stays the related entity, but a draft amendment
  // must not undo the original filing: the period is filed if ANY non-void row is filed, paid or
  // amended (cf. effectiveVatFilingStatus for VAT).
  for (const row of r.rows as ReturnStateRow[]) {
    const filed = isFiledCt(row.status) || out.get(row.period_end)?.period_filed === true;
    out.set(row.period_end, { ...row, period_filed: filed });
  }
  return out;
}

function isFiledCt(status: string): boolean {
  return ["filed", "paid", "amended"].includes(status);
}

async function hasActiveEmployees(companyId: string): Promise<boolean> {
  try {
    const r = await pool.query(
      `SELECT 1 FROM employees WHERE company_id = $1 AND status = 'active' LIMIT 1`,
      [companyId]
    );
    return (r.rowCount ?? 0) > 0;
  } catch {
    return false;
  }
}

/**
 * E3 (J3-r3): the first day of the first payroll month: the earliest payroll run's period, else
 * the month the first employee record was created. Null when neither exists.
 */
async function payrollStartDate(companyId: string): Promise<IsoDate | null> {
  try {
    const r = await pool.query(
      `SELECT LEAST(
          (SELECT MIN(make_date(period_year, period_month, 1)) FROM payroll_runs
            WHERE company_id = $1 AND status <> 'cancelled'),
          (SELECT MIN(date_trunc('month', created_at + interval '4 hours')::date) FROM employees
            WHERE company_id = $1)
        )::text AS start`,
      [companyId]
    );
    return (r.rows[0]?.start as IsoDate | null) ?? null;
  } catch {
    return null;
  }
}

async function paidPayrollPeriods(companyId: string): Promise<Set<string>> {
  try {
    const r = await pool.query(
      `SELECT period_year, period_month FROM payroll_runs
        WHERE company_id = $1 AND status IN ('paid', 'completed')`,
      [companyId]
    );
    return new Set(
      (r.rows as Array<{ period_year: number; period_month: number }>).map(
        (row) => `${row.period_year}-${String(row.period_month).padStart(2, "0")}`
      )
    );
  } catch {
    return new Set();
  }
}

/**
 * E-invoicing calendar milestones for one year, derived from einvoicingScope / EINVOICE_TIMELINE
 * (the e-invoicing settings read the same). The band comes from resolveEinvoicingBand (stored,
 * CT profile, CT revenue). A stored go-live override wins, then the band date; scope "none" has
 * no milestones; an unset band has none either, except an override's go-live date (no ASP date).
 */
export function einvoicingMilestoneSpecs(
  facts: Pick<CompanyFacts, "einvoiceScope" | "einvoiceGoLiveDate">,
  year: number,
  band: TurnoverBand | null,
  source: BandSource = "stored"
): ObligationSpec[] {
  if (facts.einvoiceScope === "none") return [];
  const status = einvoicingScope({
    einvoiceScope: facts.einvoiceScope,
    einvoiceTurnoverBand: band,
    einvoiceGoLiveDate: facts.einvoiceGoLiveDate,
  });
  const label = band ? EINVOICE_TIMELINE[band].label : null;
  const legalSource = "Ministerial Decisions 243/2025 and 244/2025 (confirm with your adviser)";
  // A band derived from CT data is an estimate: say so and point at the e-invoicing settings.
  const estimated = band !== null && (source === "ct_profile" || source === "ct_revenue");
  const note = estimated
    ? {
        en: " - estimate; set your band in e-invoicing settings",
        ar: " - تقدير؛ حدّد الشريحة في إعدادات الفوترة الإلكترونية",
      }
    : { en: "", ar: "" };
  const out: ObligationSpec[] = [];
  if (status.appointAspBy?.startsWith(`${year}-`)) {
    out.push({
      key: "einvoicing:asp",
      type: "einvoicing_milestone",
      title: `Appoint an accredited e-invoicing service provider${note.en}`,
      titleAr: `تعيين مزود خدمة فوترة إلكترونية معتمد${note.ar}`,
      dueDate: status.appointAspBy,
      legalSource,
    });
  }
  if (status.goLiveDate?.startsWith(`${year}-`)) {
    out.push({
      key: "einvoicing:golive",
      type: "einvoicing_milestone",
      title: (label ? `E-invoicing mandatory (${label.en})` : "E-invoicing mandatory") + note.en,
      titleAr:
        (label ? `إلزامية الفوترة الإلكترونية (${label.ar})` : "إلزامية الفوترة الإلكترونية") +
        note.ar,
      dueDate: status.goLiveDate,
      legalSource,
    });
  }
  return out;
}

/**
 * T-2006: a VAT calendar period is completed when its own return is filed or when the period is
 * contained within a filed return's range (same containment rule as the VAT autopilot).
 */
export function isVatPeriodCompleted(
  state: ReturnStateRow | undefined,
  coveredByFiledReturn: boolean
): boolean {
  return (
    (state ? isFiledReturnStatus(state.status, state.fta_reference_number) : false) ||
    coveredByFiledReturn
  );
}

/** One VAT return obligation (calendar key `vat:<periodEnd>`) for a period and its return state. */
function vatReturnSpec(
  p: TaxPeriod,
  state: ReturnStateRow | undefined,
  coveredByFiledReturn: boolean
): ObligationSpec {
  return {
    key: `vat:${p.periodEnd}`,
    type: "vat_return",
    title: `VAT return ${p.periodStart} to ${p.periodEnd}`,
    titleAr: `إقرار ضريبة القيمة المضافة ${p.periodStart} إلى ${p.periodEnd}`,
    dueDate: p.dueDate,
    periodStart: p.periodStart,
    periodEnd: p.periodEnd,
    legalSource: "FDL 8/2017 Art. 64; Executive Regulation Art. 59 (28 days)",
    completed: isVatPeriodCompleted(state, coveredByFiledReturn),
    relatedEntityId: state?.id ?? null,
    detail: state ? `Return status: ${state.status}` : "No VAT return prepared yet",
  };
}

/** Company facts and VAT return state, loaded once and shared by the VAT spec builders. */
export interface VatFacts {
  company: CompanyFacts;
  hasReturnRows: boolean;
  states: Map<string, ReturnStateRow>;
  returns: Map<string, ReturnLifecycle>;
}

async function loadVatFacts(companyId: string): Promise<VatFacts | null> {
  const company = await loadCompanyFacts(companyId);
  if (!company) return null;
  const { loadReturnLifecycle } = await import("./vat-autopilot.service");
  return {
    company,
    hasReturnRows: await hasVatReturnRows(companyId),
    states: await vatReturnStates(companyId),
    returns: (await loadReturnLifecycle([companyId])).get(companyId) ?? new Map(),
  };
}

export interface HistoricVat {
  specs: ObligationSpec[];
  /** Due date of the oldest period in the autopilot's lookback that is due before this year. */
  windowStartDue: IsoDate | null;
}

/** How many past VAT periods the VAT autopilot lists (`listPeriodsForCompany`, `listDueDates`). */
const VAT_LOOKBACK_PERIODS = 8;

/**
 * T-2003: VAT obligations for the periods the VAT autopilot can list (`listRecentPeriods`) whose
 * due date is before the current year. `buildObligationSpecs(year)` only covers periods due in
 * `year`, so without these a quarterly filer's older gap periods had no calendar row and could not
 * be dismissed as "filed elsewhere". The period computation is the autopilot's own, so the key and
 * the period match its `lifecycleKey`. Same rules as the yearly build: nothing before the books /
 * VAT registration (`obligationsApplyFrom`) unless a return exists, and nothing for a company that
 * is not VAT registered unless it already has a return.
 */
export async function buildHistoricVatSpecs(
  companyId: string,
  now: Date = new Date(),
  loaded?: VatFacts | null
): Promise<HistoricVat> {
  const facts = loaded === undefined ? await loadVatFacts(companyId) : loaded;
  if (!facts) return { specs: [], windowStartDue: null };
  const { company } = facts;
  const vatRegistered = isVatRegistered(company);
  const { listRecentPeriods, makeCoveringReturnId, lifecycleKey } =
    await import("./vat-autopilot.service");
  const coveringReturnId = makeCoveringReturnId(facts.returns);
  const currentYear = uaeToday(now).slice(0, 4);
  const frequency = normalizeVatFrequency(company.vatFilingFrequency);
  const vatFrom = obligationsApplyFrom(company.booksStart, company.taxRegistrationDate);
  const specs: ObligationSpec[] = [];
  let windowStartDue: IsoDate | null = null;
  for (const p of listRecentPeriods(
    frequency,
    company.vatPeriodStartMonth,
    VAT_LOOKBACK_PERIODS,
    now
  )) {
    const periodStart = p.start.toISOString().slice(0, 10);
    const periodEnd = p.end.toISOString().slice(0, 10);
    const dueDate = vatFilingDeadline(periodEnd);
    if (dueDate.slice(0, 4) >= currentYear) continue; // covered by the yearly build
    // The window is the unfiltered lookback, so rows that fall out of the specs (applyFrom moved
    // later, registration removed) are still inside it and get cleaned up.
    if (windowStartDue === null || dueDate < windowStartDue) windowStartDue = dueDate;
    const state = facts.states.get(periodEnd);
    if (!vatRegistered && !facts.hasReturnRows) continue;
    if (periodEnd < vatFrom && !state) continue;
    if (!vatRegistered && !state) continue;
    const coveredByFiledReturn =
      coveringReturnId(p.start, p.end, facts.returns.get(lifecycleKey(p.start, p.end)) ?? null) !==
      null;
    specs.push(vatReturnSpec({ periodStart, periodEnd, dueDate }, state, coveredByFiledReturn));
  }
  return { specs, windowStartDue };
}

/** Pure-ish: build the obligation specs for one company and year. */
export async function buildObligationSpecs(
  companyId: string,
  year: number,
  loaded?: VatFacts | null
): Promise<ObligationSpec[]> {
  const facts = loaded === undefined ? await loadVatFacts(companyId) : loaded;
  if (!facts) return [];
  const { company } = facts;
  const profile = await getCtProfile(companyId);
  const specs: ObligationSpec[] = [];

  // VAT returns by stagger (FDL 8/2017 Art. 64; Exec. Reg. Art. 59).
  // T-407: a company that is not registered gets no new or overdue VAT obligations, but a
  // return it already has on file (filed or otherwise) stays visible.
  const vatRegistered = isVatRegistered(company);
  if (vatRegistered || facts.hasReturnRows) {
    const { makeCoveringReturnId, lifecycleKey } = await import("./vat-autopilot.service");
    const coveringReturnId = makeCoveringReturnId(facts.returns);
    const frequency = normalizeVatFrequency(company.vatFilingFrequency);
    const vat = facts.states;
    const vatFrom = obligationsApplyFrom(company.booksStart, company.taxRegistrationDate);
    for (const p of vatPeriodsDueInYear(frequency, company.vatPeriodStartMonth, year)) {
      const state = vat.get(p.periodEnd);
      // X5 (J1 D4): no return for a period before registration / the books (unless one exists).
      if (p.periodEnd < vatFrom && !state) continue;
      if (!vatRegistered && !state) continue;
      const coveredByFiledReturn =
        coveringReturnId(
          p.periodStart,
          p.periodEnd,
          facts.returns.get(lifecycleKey(p.periodStart, p.periodEnd)) ?? null
        ) !== null;
      specs.push(vatReturnSpec(p, state, coveredByFiledReturn));
    }
  }

  // Corporate tax returns (FDL 47/2022 Art. 53): 9 months after FY end.
  const ct = await ctReturnStates(companyId);
  const ctFrom = obligationsApplyFrom(company.booksStart, profile.incorporationDate);
  for (const p of ctPeriodsDueInYear(year, company.fiscalYearStartMonth)) {
    // CT applies to financial years starting on or after 1 June 2023.
    if (p.periodEnd < "2024-05-31") continue;
    const state = ct.get(p.periodEnd);
    // X5 (J1 D4): a financial year that ended before the books / incorporation is not due here.
    if (p.periodEnd < ctFrom && !state) continue;
    specs.push({
      key: `ct:${p.periodEnd}`,
      type: "corporate_tax_return",
      title: `Corporate tax return FY ${p.periodStart} to ${p.periodEnd}`,
      titleAr: `إقرار ضريبة الشركات للسنة المالية ${p.periodStart} إلى ${p.periodEnd}`,
      dueDate: p.dueDate,
      periodStart: p.periodStart,
      periodEnd: p.periodEnd,
      legalSource: "FDL 47/2022 Art. 53(1) (9 months after the tax period)",
      completed: state ? state.period_filed === true : false,
      relatedEntityId: state?.id ?? null,
      detail: state
        ? state.period_filed && !isFiledCt(state.status)
          ? `Return status: filed; amendment in progress (${state.status})`
          : `Return status: ${state.status}`
        : "No corporate tax return prepared yet",
    });
  }

  // CT registration (one-off; FTA Decision 3/2024).
  // T-554: the deadline runs from incorporation. When the date is unknown the signup date is
  // only a stand-in, and the row says so instead of presenting an invented deadline as exact.
  const incorporationKnown = Boolean(profile.incorporationDate);
  const incorporation = profile.incorporationDate ?? company.createdAt;
  specs.push({
    key: "ct_registration",
    type: "ct_registration",
    title: "Register for corporate tax",
    titleAr: "التسجيل في ضريبة الشركات",
    dueDate: ctRegistrationDeadline(incorporation),
    legalSource: "FDL 47/2022 Art. 51; FTA Decision 3/2024",
    completed: Boolean((company.corporateTaxId ?? "").trim()),
    detail: company.corporateTaxId
      ? "Corporate tax TRN recorded"
      : incorporationKnown
        ? "No corporate tax TRN recorded"
        : "No corporate tax TRN recorded. Deadline estimated from the signup date: add the incorporation date for the exact deadline",
  });

  // Trade licence renewal + UBO confirmation (Cabinet Decision 58/2020).
  if (profile.tradeLicenceExpiry) {
    const expiry = profile.tradeLicenceExpiry;
    if (Number(expiry.slice(0, 4)) <= year) {
      specs.push({
        key: `trade_licence:${expiry}`,
        type: "trade_licence_renewal",
        title: `Renew trade licence (expires ${expiry})`,
        titleAr: `تجديد الرخصة التجارية (تنتهي في ${expiry})`,
        dueDate: expiry,
        legalSource: "Licensing authority of the emirate / free zone",
      });
    }
  }
  const uboDue = profile.tradeLicenceExpiry
    ? `${year}${profile.tradeLicenceExpiry.slice(4)}`.replace(/-02-29$/, "-02-28")
    : `${year}-12-31`;
  specs.push({
    key: `ubo:${year}`,
    type: "ubo_confirmation",
    title: `Confirm the UBO register for ${year}`,
    titleAr: `تأكيد سجل المستفيد الحقيقي لعام ${year}`,
    dueDate: uboDue,
    legalSource: "Cabinet Decision 58/2020 (UBO register; update within 15 days of change)",
    completed: profile.uboLastConfirmed
      ? daysBetween(profile.uboLastConfirmed, uboDue) <= 365 && profile.uboLastConfirmed <= uboDue
      : null,
  });

  // Excise returns: monthly, 15 days after period end.
  if (profile.exciseRegistered) {
    for (const p of monthlyPeriodsDueInYear(year, exciseFilingDeadline)) {
      specs.push({
        key: `excise:${p.periodEnd}`,
        type: "excise_return",
        title: `Excise tax return ${p.periodStart} to ${p.periodEnd}`,
        titleAr: `إقرار الضريبة الانتقائية ${p.periodStart} إلى ${p.periodEnd}`,
        dueDate: p.dueDate,
        periodStart: p.periodStart,
        periodEnd: p.periodEnd,
        legalSource: "FDL 7/2017 (Excise Tax); Cabinet Decision 52/2019 as amended (15 days)",
      });
    }
  }

  // E-invoicing milestones (MD 243/2025 and MD 244/2025).
  const resolvedBand = await resolveEinvoicingBand(companyId);
  specs.push(...einvoicingMilestoneSpecs(company, year, resolvedBand.band, resolvedBand.source));

  // Payroll / WPS: salaries through WPS by the 15th of the following month.
  if (await hasActiveEmployees(companyId)) {
    const paid = await paidPayrollPeriods(companyId);
    // E1 (J3-r2): payroll obligations start with the books (company creation / first activity),
    // not before it, unless a run was already paid for the month.
    // E3 (J3-r3): and not before the payroll did: the first payroll run's month, or the month the
    // first employee was added when no run exists yet.
    const payrollStart = await payrollStartDate(companyId);
    const wpsFrom =
      payrollStart && payrollStart > company.booksStart ? payrollStart : company.booksStart;
    for (const p of monthlyPeriodsDueInYear(year, (end) => addDays(end, 15))) {
      if (p.periodEnd < wpsFrom && !paid.has(p.periodEnd.slice(0, 7))) continue;
      specs.push({
        key: `wps:${p.periodEnd.slice(0, 7)}`,
        type: "wps_payroll",
        title: `Pay ${p.periodEnd.slice(0, 7)} salaries through WPS`,
        titleAr: `دفع رواتب ${p.periodEnd.slice(0, 7)} عبر نظام حماية الأجور`,
        dueDate: p.dueDate,
        periodStart: p.periodStart,
        periodEnd: p.periodEnd,
        legalSource: "FDL 33/2021 Art. 22; MoHRE Ministerial Resolution 43/2022 (WPS)",
        completed: paid.has(p.periodEnd.slice(0, 7)) ? true : null,
      });
    }
  }

  return specs;
}

function deriveStatus(
  spec: ObligationSpec,
  current: ObligationStatus | null,
  today: IsoDate
): ObligationStatus {
  const derived = (DERIVED_STATUS_TYPES as readonly string[]).includes(spec.type);
  if (spec.completed === true) return "completed";
  if (!derived && (current === "completed" || current === "dismissed")) return current;
  // X4 (J3): derived rows marked "not applicable" (e.g. before the company used Ticked) stay so.
  if (derived && current === "dismissed") return current;
  return spec.dueDate < today ? "overdue" : "upcoming";
}

/**
 * T-1001: a dismissal ("filed elsewhere") belongs to the period it was made for. When regeneration
 * rewrites the row's period (a monthly filer switching to quarterly turns `vat:<Mar>` from March
 * into Jan-Mar), the dismissal is dropped so it never widens to cover periods the user did not
 * dismiss: the row gets the status a non-dismissed row gets.
 */
type StoredPeriodStatus = {
  status: ObligationStatus;
  periodStart: string | null;
  periodEnd: string | null;
};

/** True when regeneration drops this stored dismissal because the period range changed. */
function dismissalDropped(spec: ObligationSpec, stored: StoredPeriodStatus | null): boolean {
  return (
    stored != null &&
    stored.status === "dismissed" &&
    ((spec.periodStart ?? null) !== stored.periodStart ||
      (spec.periodEnd ?? null) !== stored.periodEnd) &&
    (spec.periodStart != null || spec.periodEnd != null)
  );
}

function statusForRegeneration(
  spec: ObligationSpec,
  stored: StoredPeriodStatus | null
): ObligationStatus | null {
  if (!stored) return null;
  if (dismissalDropped(spec, stored)) return null;
  return stored.status;
}

/** Obligation types whose stale generated rows are removed on regeneration. */
const REMOVABLE_TYPES: readonly string[] = [
  "trade_licence_renewal",
  "excise_return",
  "wps_payroll",
  "einvoicing_milestone",
  "vat_return",
  "corporate_tax_return",
];

export interface GenerateResult {
  year: number;
  generated: number;
  removed: number;
}

/**
 * The e-invoicing milestones of every year they fall in (a milestone has one stored row, keyed
 * without a year). Used to refresh or remove rows that a run for another year would not see.
 */
async function einvoicingMilestoneSpecsAnyYear(companyId: string): Promise<ObligationSpec[]> {
  const company = await loadCompanyFacts(companyId);
  if (!company) return [];
  const resolved = await resolveEinvoicingBand(companyId);
  const status = einvoicingScope({
    einvoiceScope: company.einvoiceScope,
    einvoiceTurnoverBand: resolved.band,
    einvoiceGoLiveDate: company.einvoiceGoLiveDate,
  });
  const years = new Set<number>();
  for (const d of [status.appointAspBy, status.goLiveDate]) {
    if (d) years.add(Number(d.slice(0, 4)));
  }
  return [...years].flatMap((y) =>
    einvoicingMilestoneSpecs(company, y, resolved.band, resolved.source)
  );
}

/**
 * T-2014: $14 is "this run may drop a dismissal" (the T-2004 period-range rule, decided under the
 * row lock). Without it a stored 'dismissed' status survives the update, so a dismissal made after
 * generateObligations took its snapshot is never overwritten with upcoming/overdue. A spec that
 * is completed still wins (the filing is done). When $14 is false and the stored row is dismissed
 * for a different period range, the WHERE skips the update (no row returned) and the caller falls
 * through to the locked T-2004 transaction, which applies and audits the drop.
 *
 * T-2017 closes the reverse direction. $15 is the stored status the run's status was carried over
 * from (a snapshot 'dismissed', or 'completed' on a non-derived row; null when nothing was
 * carried). If the stored status has changed since the snapshot (the user reopened the row), the
 * WHERE skips the update, so a carried status never overwrites a different stored one, and the
 * caller re-decides under the row lock. $16 is true only inside that locked transaction: a
 * dismissed row flipping to completed (a filed return outranks the dismissal) is applied only
 * there, where the flip is audited with the system actor. A user-completed non-derived row is
 * likewise never reopened by a snapshot that saw it open: the update is skipped and the locked
 * path keeps the stored 'completed'.
 */
const DERIVED_TYPES_SQL = DERIVED_STATUS_TYPES.map((t) => `'${t}'`).join(", ");

export const UPSERT_OBLIGATION_SQL = `INSERT INTO compliance_calendar
         (company_id, event_type, description, event_date, reminder_days, status, completed_at,
          source, obligation_key, obligation_type, title_ar, period_start, period_end,
          related_entity_id, legal_source)
       VALUES ($1, $2, $3, $4::date, $5, $6, CASE WHEN $6 = 'completed' THEN now() END,
               'generated', $7, $8, $9, $10::date, $11::date, $12, $13)
       ON CONFLICT (company_id, obligation_key) WHERE obligation_key IS NOT NULL
       DO UPDATE SET
         event_type = EXCLUDED.event_type,
         description = EXCLUDED.description,
         event_date = EXCLUDED.event_date,
         status = CASE
           WHEN compliance_calendar.status = 'dismissed' AND EXCLUDED.status <> 'completed'
                AND NOT $14::boolean
             THEN compliance_calendar.status
           ELSE EXCLUDED.status END,
         completed_at = CASE
           WHEN EXCLUDED.status = 'completed'
             THEN COALESCE(compliance_calendar.completed_at, now())
           WHEN compliance_calendar.status = 'dismissed' AND NOT $14::boolean
             THEN compliance_calendar.completed_at
           ELSE NULL END,
         obligation_type = EXCLUDED.obligation_type,
         title_ar = EXCLUDED.title_ar,
         period_start = EXCLUDED.period_start,
         period_end = EXCLUDED.period_end,
         related_entity_id = EXCLUDED.related_entity_id,
         legal_source = EXCLUDED.legal_source,
         updated_at = now()
       WHERE ($14::boolean OR NOT (
         compliance_calendar.status = 'dismissed'
         AND (compliance_calendar.period_start IS DISTINCT FROM EXCLUDED.period_start
              OR compliance_calendar.period_end IS DISTINCT FROM EXCLUDED.period_end)
         AND (EXCLUDED.period_start IS NOT NULL OR EXCLUDED.period_end IS NOT NULL)))
         AND ($15::text IS NULL OR compliance_calendar.status = $15::text)
         AND ($16::boolean OR $14::boolean OR NOT (
           compliance_calendar.status = 'dismissed' AND EXCLUDED.status = 'completed'))
         AND NOT (
           compliance_calendar.status = 'completed' AND EXCLUDED.status <> 'completed'
           AND EXCLUDED.obligation_type NOT IN (${DERIVED_TYPES_SQL}))
       RETURNING id`;

/** Generate (upsert) the obligations of `year`; idempotent. */
export async function generateObligations(
  companyId: string,
  year: number,
  now: Date = new Date(),
  opts: { includeHistoricVat?: boolean } = {}
): Promise<GenerateResult> {
  const today = uaeToday(now);
  const facts = await loadVatFacts(companyId);
  const historic: HistoricVat = opts.includeHistoricVat
    ? await buildHistoricVatSpecs(companyId, now, facts)
    : { specs: [], windowStartDue: null };
  const historicVat = historic.specs;
  const specs = [...(await buildObligationSpecs(companyId, year, facts)), ...historicVat];
  const existing = await pool.query(
    `SELECT obligation_key, status, period_start::text AS period_start,
            period_end::text AS period_end
       FROM compliance_calendar
      WHERE company_id = $1 AND source = 'generated'`,
    [companyId]
  );
  const storedOf = new Map<
    string,
    { status: ObligationStatus; periodStart: string | null; periodEnd: string | null }
  >(
    (
      existing.rows as Array<{
        obligation_key: string;
        status: ObligationStatus;
        period_start: string | null;
        period_end: string | null;
      }>
    ).map((r) => [
      r.obligation_key,
      { status: r.status, periodStart: r.period_start, periodEnd: r.period_end },
    ])
  );
  const statusOf = new Map<string, ObligationStatus>([...storedOf].map(([k, v]) => [k, v.status]));
  const upsert = async (spec: ObligationSpec) => {
    const run = async (q: Queryable, stored: StoredPeriodStatus | null, locked: boolean) => {
      const carried = statusForRegeneration(spec, stored);
      const status = deriveStatus(spec, carried, today);
      // T-2017: the stored status this run's status was carried over from (see the SQL comment).
      const carriedFrom =
        carried != null &&
        status === carried &&
        (carried === "dismissed" || carried === "completed")
          ? carried
          : null;
      const res = await q.query(UPSERT_OBLIGATION_SQL, [
        companyId,
        EVENT_TYPE[spec.type],
        spec.detail ? `${spec.title} — ${spec.detail}` : spec.title,
        spec.dueDate,
        REMINDER_OFFSETS.join(","),
        status,
        spec.key,
        spec.type,
        spec.titleAr,
        spec.periodStart ?? null,
        spec.periodEnd ?? null,
        spec.relatedEntityId ?? null,
        spec.legalSource,
        dismissalDropped(spec, stored),
        carriedFrom,
        locked,
      ]);
      return { status, applied: res.rows.length > 0 };
    };
    const prior = storedOf.get(spec.key) ?? null;
    if (!dismissalDropped(spec, prior)) {
      if ((await run(pool, prior, false)).applied) return;
      // The row changed since the snapshot (dismissed with another period range, reopened, or a
      // dismissal that a filed return now supersedes): take the locked path.
    }
    // T-2004: the dismissal ("filed elsewhere") is dropped because the period range changed. Lock
    // the row and re-read it, so two regenerations racing on the same row audit the drop once (the
    // loser sees the status the winner wrote), and write the audit row in the same transaction.
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      const locked = await client.query(
        `SELECT id, status, period_start::text AS period_start, period_end::text AS period_end
           FROM compliance_calendar
          WHERE company_id = $1 AND obligation_key = $2 AND source = 'generated'
          FOR UPDATE`,
        [companyId, spec.key]
      );
      const row = locked.rows[0] as
        | {
            id: string;
            status: ObligationStatus;
            period_start: string | null;
            period_end: string | null;
          }
        | undefined;
      const fresh: StoredPeriodStatus | null = row
        ? { status: row.status, periodStart: row.period_start, periodEnd: row.period_end }
        : null;
      const { status, applied } = await run(client, fresh, true);
      if (!applied) {
        // Cannot happen under the row lock ($14 matches the re-read row); never fail the run.
        log.warn(
          { companyId, obligationKey: spec.key },
          "obligation upsert skipped under the row lock"
        );
      }
      if (row && dismissalDropped(spec, fresh)) {
        const { recordAudit } = await import("./audit.service");
        await recordAudit({
          userId: null, // system actor: regeneration, not a person
          companyId,
          action: "compliance_obligation.dismissal_dropped",
          entityType: "compliance_calendar",
          entityId: row.id,
          before: {
            status: "dismissed",
            periodStart: row.period_start,
            periodEnd: row.period_end,
          },
          after: {
            status,
            periodStart: spec.periodStart ?? null,
            periodEnd: spec.periodEnd ?? null,
          },
          extra: {
            obligationKey: spec.key,
            droppedBy: "system_regeneration",
            reason: "period_range_changed",
          },
          client,
          required: true,
        });
      }
      if (row && fresh?.status === "dismissed" && status === "completed" && applied) {
        if (!dismissalDropped(spec, fresh)) {
          // T-2017: a filed return outranks the dismissal ("filed elsewhere"); audit the flip.
          // If the filing is later undone the row reopens (overdue/upcoming) and the dismissal is
          // NOT restored: a dismissal asserts the obligation was met elsewhere, and a withdrawn
          // filing makes that unverifiable, so open is the safe state; the user re-dismisses
          // with a fresh note if it still applies. The trail above shows what was superseded.
          const { recordAudit } = await import("./audit.service");
          await recordAudit({
            userId: null, // system actor: regeneration, not a person
            companyId,
            action: "compliance_obligation.dismissal_superseded",
            entityType: "compliance_calendar",
            entityId: row.id,
            before: { status: "dismissed" },
            after: { status: "completed" },
            extra: {
              obligationKey: spec.key,
              relatedEntityId: spec.relatedEntityId ?? null,
              periodStart: spec.periodStart ?? null,
              periodEnd: spec.periodEnd ?? null,
              supersededBy: "system_regeneration",
              reason:
                spec.type === "vat_return" || spec.type === "corporate_tax_return"
                  ? "return_filed"
                  : spec.type === "ct_registration"
                    ? "registration_recorded"
                    : "obligation_satisfied",
            },
            client,
            required: true,
          });
        }
      }
      await client.query("COMMIT");
    } catch (err) {
      await client.query("ROLLBACK").catch(() => undefined);
      throw err;
    } finally {
      client.release();
    }
  };
  // A historic period that is already filed and has no stored row is not stored (it would only
  // add a completed row for every old return); one already stored keeps being refreshed.
  const historicKeys = new Set(historicVat.map((h) => h.key));
  for (const spec of specs) {
    if (historicKeys.has(spec.key) && spec.completed && !storedOf.has(spec.key)) continue;
    await upsert(spec);
  }
  // E-invoicing milestones are not tied to one calendar year: a milestone dated 2026 must be
  // refreshed (or removed) by a 2027 run. Refresh open rows whose key is still current.
  const einvoiceSpecs = await einvoicingMilestoneSpecsAnyYear(companyId);
  const generatedKeys = new Set(specs.map((s) => s.key));
  for (const spec of einvoiceSpecs) {
    const prior = statusOf.get(spec.key);
    if (generatedKeys.has(spec.key) || !prior) continue;
    if (prior === "completed" || prior === "dismissed") continue;
    await upsert(spec);
  }

  // Rows generated earlier for this year from settings that changed (e.g. a new licence expiry or
  // a changed VAT stagger) no longer apply. Untouched ones are deleted. A row a user has acted on
  // (marked not applicable, completed, or linked to a document requirement) is kept as history:
  // its note lives only in audit_logs. Dismissed and completed rows are inert in every live read
  // (never overdue, upcoming, next-open, counted or reminded), so they stay out of the way at
  // any date. Only manual rows carry a requirement link, so that clause never keeps an open
  // generated row.
  const keys = specs.map((s) => s.key);
  const removed = await pool.query(
    `DELETE FROM compliance_calendar
      WHERE company_id = $1 AND source = 'generated'
        AND EXTRACT(YEAR FROM event_date) = $2
        AND NOT (obligation_key = ANY($3::text[]))
        AND obligation_type = ANY($4::text[])
        AND status NOT IN ('dismissed', 'completed')
        AND linked_requirement_id IS NULL`,
    [companyId, year, keys, REMOVABLE_TYPES]
  );
  // E-invoicing rows of any year whose key is no longer produced (band set to none or unset, the
  // suggestion gone): same keep rules, but not scoped to `year`, so a stale prior-year estimate
  // is removed too.
  const staleEinvoice = await pool.query(
    `DELETE FROM compliance_calendar
      WHERE company_id = $1 AND source = 'generated'
        AND obligation_type = 'einvoicing_milestone'
        AND NOT (obligation_key = ANY($2::text[]))
        AND status NOT IN ('dismissed', 'completed')
        AND linked_requirement_id IS NULL`,
    [companyId, einvoiceSpecs.map((s) => s.key)]
  );
  // T-2003: historic VAT rows (due before `year`) that this run no longer produces (a stagger or
  // frequency change) go the same way, but only within the window it covers, so a row an older
  // run stored for a period further back is left alone.
  let staleHistoric = 0;
  if (opts.includeHistoricVat && historic.windowStartDue) {
    const r = await pool.query(
      `DELETE FROM compliance_calendar
        WHERE company_id = $1 AND source = 'generated'
          AND obligation_type = 'vat_return'
          AND event_date >= $2::date AND event_date < make_date($3::int, 1, 1)
          AND NOT (obligation_key = ANY($4::text[]))
          AND status NOT IN ('dismissed', 'completed')
          AND linked_requirement_id IS NULL`,
      [companyId, historic.windowStartDue, year, historicVat.map((s) => s.key)]
    );
    staleHistoric = r.rowCount ?? 0;
  }
  return {
    year,
    generated: specs.length,
    removed: (removed.rowCount ?? 0) + (staleEinvoice.rowCount ?? 0) + staleHistoric,
  };
}

export interface CalendarRow {
  id: string;
  companyId: string;
  source: "manual" | "generated";
  obligationKey: string | null;
  obligationType: string | null;
  eventType: string;
  title: string;
  titleAr: string | null;
  description: string;
  dueDate: IsoDate;
  eventDate: string;
  periodStart: IsoDate | null;
  periodEnd: IsoDate | null;
  status: ObligationStatus;
  statusDerived: boolean;
  daysUntilDue: number;
  relatedEntityId: string | null;
  legalSource: string | null;
  /** Key + params for a known citation (`shared/server-copy.ts`); null for free text. */
  legalSourceCopy: CopyDescriptor | null;
  reminderDays: string;
  remindersSent: string;
  completedAt: string | null;
  /** False for an obligation computed on read but not stored yet (id `preview:<key>`). */
  persisted: boolean;
  linkedRequirementId?: string | null;
}

interface CalendarDbRow {
  id: string;
  company_id: string;
  source: "manual" | "generated";
  obligation_key: string | null;
  obligation_type: string | null;
  event_type: string;
  description: string;
  title_ar: string | null;
  due: string;
  event_date: string;
  period_start: string | null;
  period_end: string | null;
  status: ObligationStatus;
  related_entity_id: string | null;
  legal_source: string | null;
  reminder_days: string;
  reminders_sent: string;
  completed_at: string | null;
  linked_requirement_id: string | null;
  persisted?: boolean;
}

function toRow(r: CalendarDbRow, today: IsoDate, includeFirmLinks: boolean): CalendarRow {
  const status =
    r.status === "upcoming" && r.due < today
      ? "overdue"
      : r.status === "overdue" && r.due >= today
        ? "upcoming"
        : r.status;
  const row: CalendarRow = {
    id: r.id,
    companyId: r.company_id,
    source: r.source,
    obligationKey: r.obligation_key,
    obligationType: r.obligation_type,
    eventType: r.event_type,
    title: r.description.split(" — ")[0],
    titleAr: r.title_ar,
    description: r.description,
    dueDate: r.due,
    eventDate: new Date(r.event_date).toISOString(),
    periodStart: r.period_start,
    periodEnd: r.period_end,
    status,
    statusDerived:
      r.source === "generated" &&
      (DERIVED_STATUS_TYPES as readonly string[]).includes(r.obligation_type ?? ""),
    daysUntilDue: daysBetween(today, r.due),
    relatedEntityId: r.related_entity_id,
    legalSource: r.legal_source,
    legalSourceCopy: describeLegalSource(r.legal_source),
    reminderDays: r.reminder_days,
    remindersSent: r.reminders_sent,
    completedAt: r.completed_at ? new Date(r.completed_at).toISOString() : null,
    persisted: r.persisted !== false,
  };
  // Document requirements are an NR-firm-only feature: hide the link from customers.
  if (includeFirmLinks) row.linkedRequirementId = r.linked_requirement_id;
  return row;
}

const SELECT_ROWS = `SELECT id, company_id, source, obligation_key, obligation_type, event_type,
         description, title_ar, ((event_date)::date)::text AS due, event_date,
         period_start::text AS period_start, period_end::text AS period_end, status,
         related_entity_id, legal_source, reminder_days, reminders_sent, completed_at,
         linked_requirement_id
    FROM compliance_calendar`;

/** The id given to an obligation that is computed but not stored yet. */
export const PREVIEW_ID_PREFIX = "preview:";

function specDescription(spec: ObligationSpec): string {
  return spec.detail ? `${spec.title} — ${spec.detail}` : spec.title;
}

/**
 * Overlay the live obligation specs on the stored rows (read-only, S4).
 *
 * GET never writes: the stored calendar is refreshed by the daily job and when
 * the inputs change (compliance-obligation-refresh observer). Reads merge the
 * freshly computed specs of the current and next year so statuses that follow
 * a return, new periods after a stagger change and companies whose calendar
 * was never stored are still shown correctly. Computed-but-unstored rows carry
 * `persisted: false` and an id of `preview:<obligation key>`.
 */
async function mergeLiveSpecs(
  companyId: string,
  stored: CalendarDbRow[],
  today: IsoDate,
  now: Date
): Promise<CalendarDbRow[]> {
  const year = Number(today.slice(0, 4));
  const specsByYear = new Map<number, ObligationSpec[]>();
  const specByKey = new Map<string, ObligationSpec>();
  const facts = await loadVatFacts(companyId);
  for (const y of [year, year + 1]) {
    const specs = await buildObligationSpecs(companyId, y, facts);
    specsByYear.set(y, specs);
    for (const spec of specs) specByKey.set(spec.key, spec);
  }
  // T-2003: older VAT periods the VAT autopilot can list. A stored row keeps showing whatever its
  // status; a period that is not stored yet is previewed only while it still needs attention
  // (a filed one would only add a completed row for every old return).
  const historic = await buildHistoricVatSpecs(companyId, now, facts);
  const historicKeys = new Set<string>();
  for (const spec of historic.specs) {
    if (specByKey.has(spec.key)) continue;
    historicKeys.add(spec.key);
    specByKey.set(spec.key, spec);
  }
  const out: CalendarDbRow[] = [];
  const storedKeys = new Set<string>();
  for (const row of stored) {
    if (row.obligation_key) storedKeys.add(row.obligation_key);
    if (row.source !== "generated" || !row.obligation_key) {
      out.push(row);
      continue;
    }
    const spec = specByKey.get(row.obligation_key);
    if (!spec) {
      // Regeneration would delete this row (settings changed); hide it now. Same for a historic
      // VAT row inside the autopilot's window that no longer applies (applyFrom moved later).
      if (
        row.obligation_type === "vat_return" &&
        historic.windowStartDue &&
        row.due >= historic.windowStartDue &&
        row.due.slice(0, 4) < String(year) &&
        row.status !== "dismissed" &&
        row.status !== "completed" &&
        !row.linked_requirement_id
      )
        continue;
      const rowYear = Number(row.due.slice(0, 4));
      const regenerated = specsByYear.get(rowYear);
      if (regenerated && REMOVABLE_TYPES.includes(row.obligation_type ?? "")) continue;
      out.push(row);
      continue;
    }
    out.push({
      ...row,
      event_type: EVENT_TYPE[spec.type],
      description: specDescription(spec),
      due: spec.dueDate,
      event_date: spec.dueDate,
      status: deriveStatus(
        spec,
        statusForRegeneration(spec, {
          status: row.status,
          periodStart: row.period_start,
          periodEnd: row.period_end,
        }),
        today
      ),
      obligation_type: spec.type,
      title_ar: spec.titleAr,
      period_start: spec.periodStart ?? null,
      period_end: spec.periodEnd ?? null,
      related_entity_id: spec.relatedEntityId ?? null,
      legal_source: spec.legalSource,
    });
  }
  for (const spec of specByKey.values()) {
    if (storedKeys.has(spec.key)) continue;
    if (historicKeys.has(spec.key) && spec.completed) continue;
    out.push({
      id: `${PREVIEW_ID_PREFIX}${spec.key}`,
      company_id: companyId,
      source: "generated",
      obligation_key: spec.key,
      obligation_type: spec.type,
      event_type: EVENT_TYPE[spec.type],
      description: specDescription(spec),
      title_ar: spec.titleAr,
      due: spec.dueDate,
      event_date: spec.dueDate,
      period_start: spec.periodStart ?? null,
      period_end: spec.periodEnd ?? null,
      status: deriveStatus(spec, null, today),
      related_entity_id: spec.relatedEntityId ?? null,
      legal_source: spec.legalSource,
      reminder_days: REMINDER_OFFSETS.join(","),
      reminders_sent: "",
      completed_at: null,
      linked_requirement_id: null,
      persisted: false,
    });
  }
  return out;
}

function compareRows(a: CalendarDbRow, b: CalendarDbRow): number {
  if (a.due !== b.due) return a.due < b.due ? -1 : 1;
  const ak = a.obligation_key;
  const bk = b.obligation_key;
  if (ak !== bk) {
    if (ak === null) return 1;
    if (bk === null) return -1;
    return ak < bk ? -1 : 1;
  }
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * The company's calendar. Read-only: stored rows merged with the live specs
 * (pass `live: false` for the stored rows only).
 */
export async function listCalendar(
  companyId: string,
  opts: {
    from?: IsoDate;
    to?: IsoDate;
    includeFirmLinks?: boolean;
    now?: Date;
    live?: boolean;
  } = {}
): Promise<CalendarRow[]> {
  const today = uaeToday(opts.now);
  const r = await pool.query(`${SELECT_ROWS} WHERE company_id = $1`, [companyId]);
  let rows = r.rows as CalendarDbRow[];
  if (opts.live !== false)
    rows = await mergeLiveSpecs(companyId, rows, today, opts.now ?? new Date());
  return rows
    .filter((row) => (!opts.from || row.due >= opts.from) && (!opts.to || row.due <= opts.to))
    .sort(compareRows)
    .map((row) => toRow(row, today, opts.includeFirmLinks === true));
}

/**
 * T-1001: the VAT periods a user has marked "not applicable / filed elsewhere" on the calendar
 * (a dismissed `vat_return` row), per company, as `start|end` keys ("YYYY-MM-DD|YYYY-MM-DD", the
 * VAT autopilot's `lifecycleKey`). Undoing the dismissal moves the row off `dismissed`, so the
 * period drops out of the set and is due again. Tenant-scoped by `company_id`.
 */
export async function loadDismissedVatPeriods(
  companyIds: string[]
): Promise<Map<string, Set<string>>> {
  const out = new Map<string, Set<string>>();
  if (companyIds.length === 0) return out;
  const r = await pool.query(
    `SELECT company_id, period_start::text AS period_start, period_end::text AS period_end
       FROM compliance_calendar
      WHERE company_id = ANY($1::uuid[])
        AND obligation_type = 'vat_return'
        AND status = 'dismissed'
        AND period_start IS NOT NULL AND period_end IS NOT NULL`,
    [companyIds]
  );
  for (const row of r.rows as Array<{
    company_id: string;
    period_start: string;
    period_end: string;
  }>) {
    const set = out.get(String(row.company_id)) ?? new Set<string>();
    set.add(`${row.period_start}|${row.period_end}`);
    out.set(String(row.company_id), set);
  }
  return out;
}

/** A stored generated row by obligation key (used to persist a preview row on write). */
export async function getCalendarRowByKey(
  companyId: string,
  obligationKey: string
): Promise<CalendarRow | null> {
  const r = await pool.query(`${SELECT_ROWS} WHERE company_id = $1 AND obligation_key = $2`, [
    companyId,
    obligationKey,
  ]);
  const row = r.rows[0] as CalendarDbRow | undefined;
  return row ? toRow(row, uaeToday(), false) : null;
}

export async function getCalendarRow(
  companyId: string,
  id: string,
  includeFirmLinks = false
): Promise<CalendarRow | null> {
  const r = await pool.query(`${SELECT_ROWS} WHERE company_id = $1 AND id = $2`, [companyId, id]);
  const row = r.rows[0] as CalendarDbRow | undefined;
  return row ? toRow(row, uaeToday(), includeFirmLinks) : null;
}

/** Upcoming (not completed/dismissed) obligations due within `days` (default 30). */
export async function listUpcoming(
  companyId: string,
  opts: { days?: number; now?: Date } = {}
): Promise<CalendarRow[]> {
  const today = uaeToday(opts.now);
  const to = addDays(today, opts.days ?? 30);
  const rows = await listCalendar(companyId, { to, now: opts.now });
  return rows.filter((r) => r.status === "upcoming" || r.status === "overdue");
}

/** Next open obligation of a type (overview roll-forward). */
export async function nextOpenObligation(
  companyId: string,
  type: ObligationType,
  now: Date = new Date()
): Promise<CalendarRow | null> {
  const rows = await listCalendar(companyId, { now });
  return (
    rows.find(
      (r) => r.obligationType === type && (r.status === "upcoming" || r.status === "overdue")
    ) ?? null
  );
}

/** Store the current and next year (daily job, change observer and explicit generate). */
export async function ensureGenerated(companyId: string, now: Date = new Date()): Promise<void> {
  const year = Number(uaeToday(now).slice(0, 4));
  await generateObligations(companyId, year, now, { includeHistoricVat: true });
  await generateObligations(companyId, year + 1, now);
}

/**
 * Daily scan: regenerate and emit compliance.deadline_due once per reminder
 * offset (30/14/7/1 days) for every open obligation.
 */
export async function runDeadlineScan(now: Date = new Date()): Promise<{ emitted: number }> {
  const today = uaeToday(now);
  const companies = await pool.query(
    `SELECT id FROM companies WHERE COALESCE(deleted_at IS NULL, true)`
  );
  let emitted = 0;
  for (const { id } of companies.rows as Array<{ id: string }>) {
    try {
      await ensureGenerated(id, now);
      const rows = await listCalendar(id, {
        from: today,
        to: addDays(today, 31),
        now,
        live: false,
      });
      for (const row of rows) {
        if (row.status !== "upcoming") continue;
        const offset = REMINDER_OFFSETS.find((d) => d === row.daysUntilDue);
        if (!offset) continue;
        const sent = new Set(row.remindersSent.split(",").filter(Boolean));
        if (sent.has(String(offset))) continue;
        sent.add(String(offset));
        await pool.query(
          `UPDATE compliance_calendar SET reminders_sent = $3, updated_at = now()
            WHERE company_id = $1 AND id = $2`,
          [id, row.id, [...sent].join(",")]
        );
        emitDomainEvent("compliance.deadline_due", {
          companyId: id,
          entityId: row.id,
          obligation: row.obligationType ?? row.eventType,
          dueDate: row.dueDate,
        });
        emitted += 1;
      }
    } catch (err) {
      log.error({ companyId: id, err: (err as Error).message }, "deadline scan failed");
    }
  }
  return { emitted };
}

/** Register the service and the daily job (idempotent). */
export function registerComplianceObligations(): void {
  if (!has("compliance.listUpcoming")) provide("compliance.listUpcoming", listUpcoming);
  if (!listJobs().some((j) => j.name === "compliance.deadlineScan")) {
    registerJob({
      name: "compliance.deadlineScan",
      cron: "10 1 * * *",
      description: "Generate compliance obligations and emit 30/14/7/1-day deadline reminders",
      run: async () => {
        await runDeadlineScan();
      },
    });
  }
}

export { lastDayOfMonth };
