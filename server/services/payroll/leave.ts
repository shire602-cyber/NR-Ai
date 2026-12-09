/**
 * Leave management (R09-15): leave types with entitlement/accrual, requests
 * with an approval step, balances, and the per-period leave days that feed
 * payroll (unpaid days reduce pay) and the WPS SIF (days on leave).
 *
 * Default types follow Federal Decree-Law 33/2021 (counsel review, see
 * docs/payroll-legal-parameters.md): annual 30 days/year (accrued monthly),
 * sick 90 days (first 15 full pay — tracked as paid here; the half/unpaid
 * tiers are entered as separate requests), unpaid leave.
 */
import { DomainError } from "../../errors";
import type { LedgerTx } from "../../ledger";
import { completedAnniversaries, daysBetween, utcDate } from "./calc";
import { dayOf, num, q, q1 } from "./sql";

export const DEFAULT_LEAVE_TYPES = [
  {
    code: "annual",
    nameEn: "Annual leave",
    nameAr: "إجازة سنوية",
    isPaid: true,
    annualEntitlementDays: 30,
    accrualMethod: "monthly",
    carryForwardMaxDays: 15,
  },
  {
    code: "sick",
    nameEn: "Sick leave",
    nameAr: "إجازة مرضية",
    isPaid: true,
    annualEntitlementDays: 15,
    accrualMethod: "annual",
    carryForwardMaxDays: 0,
  },
  {
    code: "unpaid",
    nameEn: "Unpaid leave",
    nameAr: "إجازة بدون راتب",
    isPaid: false,
    annualEntitlementDays: 0,
    accrualMethod: "none",
    carryForwardMaxDays: 0,
  },
] as const;

export async function ensureDefaultLeaveTypes(companyId: string): Promise<void> {
  for (const t of DEFAULT_LEAVE_TYPES) {
    await q(
      `INSERT INTO leave_types (company_id, code, name_en, name_ar, is_paid, annual_entitlement_days,
                                accrual_method, carry_forward_max_days)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
       ON CONFLICT (company_id, code) DO NOTHING`,
      [
        companyId,
        t.code,
        t.nameEn,
        t.nameAr,
        t.isPaid,
        t.annualEntitlementDays,
        t.accrualMethod,
        t.carryForwardMaxDays,
      ]
    );
  }
}

const overlapDays = (aStart: string, aEnd: string, bStart: string, bEnd: string): number => {
  const s = aStart > bStart ? aStart : bStart;
  const e = aEnd < bEnd ? aEnd : bEnd;
  if (e < s) return 0;
  return daysBetween(utcDate(s), utcDate(e)) + 1;
};

interface LeaveRow {
  employee_id: string;
  start_date: unknown;
  end_date: unknown;
  days: unknown;
  is_paid: boolean;
}

/** Approved leave days per employee that fall inside [start, end] (ISO dates). */
export async function leaveDaysInRange(
  companyId: string,
  start: string,
  end: string,
  tx?: LedgerTx,
  employeeId?: string
): Promise<Map<string, { paid: number; unpaid: number }>> {
  const rows = await q<LeaveRow>(
    `SELECT r.employee_id, r.start_date, r.end_date, r.days, t.is_paid
       FROM leave_requests r JOIN leave_types t ON t.id = r.leave_type_id
      WHERE r.company_id = $1 AND r.status = 'approved'
        AND r.start_date <= $3::date AND r.end_date >= $2::date
        ${employeeId ? "AND r.employee_id = $4" : ""}`,
    employeeId ? [companyId, start, end, employeeId] : [companyId, start, end],
    tx
  );
  const out = new Map<string, { paid: number; unpaid: number }>();
  for (const r of rows) {
    const rs = dayOf(r.start_date);
    const re = dayOf(r.end_date);
    if (!rs || !re || !r.employee_id) continue;
    const span = daysBetween(utcDate(rs), utcDate(re)) + 1;
    const ov = overlapDays(rs, re, start, end);
    // Requests can be shorter than their calendar span (weekends): prorate.
    const days = Math.round(((num(r.days) * ov) / span) * 2) / 2;
    const cur = out.get(r.employee_id) ?? { paid: 0, unpaid: 0 };
    if (r.is_paid) cur.paid += days;
    else cur.unpaid += days;
    out.set(r.employee_id, cur);
  }
  return out;
}

/** Calendar span of a request in days (inclusive). */
export function requestSpanDays(startDate: string, endDate: string): number {
  return daysBetween(utcDate(startDate), utcDate(endDate)) + 1;
}

export interface LeaveBalance {
  leaveTypeId: string;
  code: string;
  nameEn: string;
  nameAr: string | null;
  isPaid: boolean;
  /** The leave type's accrual method ("monthly" | "annual" | "none"); display hint only. */
  accrualMethod: string;
  entitlementDays: number;
  accruedDays: number;
  /** Unused days carried in from earlier years (capped at the type's carry_forward_max_days). */
  carriedInDays: number;
  takenDays: number;
  pendingDays: number;
  balanceDays: number;
}

const round2 = (n: number): number => Math.round(n * 100) / 100;

/** Entitlement accrued in the leave year that contains `asOf` (days, 2 dp). */
function accruedInYear(
  accrualMethod: string,
  entitlement: number,
  join: string | null,
  asOf: string,
  trackFrom: string | null = null
): number {
  const year = Number(asOf.slice(0, 4));
  const yearStart = `${year}-01-01`;
  // Nothing accrues before leave tracking began (T-239).
  if (trackFrom && asOf < trackFrom) return 0;
  // Monthly accrual starts at the join date, or at the tracking-start date when leave
  // tracking began later in the year (T-239); both only matter inside their own year.
  let accrualStart = join && join > yearStart ? join : yearStart;
  if (trackFrom && trackFrom > accrualStart) accrualStart = trackFrom;
  let accrued = 0;
  if (accrualMethod === "monthly") {
    let months = 0;
    if (asOf >= accrualStart) {
      const a = utcDate(accrualStart);
      const b = utcDate(asOf);
      let m = (b.getUTCFullYear() - a.getUTCFullYear()) * 12 + (b.getUTCMonth() - a.getUTCMonth());
      if (b.getUTCDate() >= a.getUTCDate()) m += 1; // the running month counts once started
      months = Math.max(0, Math.min(12, m));
    }
    accrued = (entitlement * months) / 12;
  } else if (accrualMethod === "annual") {
    const reached = join ? completedAnniversaries(utcDate(join), utcDate(asOf)).years >= 1 : false;
    accrued = reached || !join ? entitlement : 0;
    // Tracking began mid-year: the annual grant is prorated by the months from the
    // tracking date to year end, like the monthly method (T-239). Leave earned before
    // go-live is not known to the system; enter it as an explicit encashment.
    if (
      accrued > 0 &&
      trackFrom &&
      trackFrom > yearStart &&
      trackFrom.slice(0, 4) === String(year)
    ) {
      const a = utcDate(trackFrom);
      const m = 11 - a.getUTCMonth() + 1;
      accrued = (accrued * Math.min(12, Math.max(0, m))) / 12;
    }
  }
  return round2(accrued);
}

/**
 * Balance for the calendar leave year containing `asOf`: this year's accrued
 * entitlement plus the carry-in from earlier years, minus approved days taken.
 * Monthly accrual = entitlement x months served in the year / 12 (from the
 * join date when it falls in the year); annual accrual = the full entitlement
 * once the first service anniversary is reached.
 *
 * Carry-in for year Y = min(carry_forward_max_days, max(0, accrued(Y-1) +
 * carryIn(Y-1) - approvedTaken(Y-1))), iterated from the tracking start year (T-224); the tracking-start year accrues from the tracking-start date (T-239).
 * Types with no carry-forward allowance, and employees with no join date,
 * carry nothing.
 */
export async function leaveBalances(
  companyId: string,
  employeeId: string,
  asOf: string,
  tx?: LedgerTx
): Promise<LeaveBalance[]> {
  const emp = await q1<{ join_date: unknown; created_day: unknown; opening_as_of: unknown }>(
    `SELECT join_date,
            to_char(created_at + interval '4 hours', 'YYYY-MM-DD') AS created_day,
            opening_gratuity_as_of AS opening_as_of
       FROM employees WHERE id = $1 AND company_id = $2`,
    [employeeId, companyId],
    tx
  );
  if (!emp) throw new DomainError("EMPLOYEE_NOT_FOUND", 404, undefined, "Employee not found");
  const year = Number(asOf.slice(0, 4));
  const yearEnd = `${year}-12-31`;
  const join = dayOf(emp.join_date);
  const types = await q<{
    id: string;
    code: string;
    name_en: string;
    name_ar: string | null;
    is_paid: boolean;
    annual_entitlement_days: unknown;
    accrual_method: string;
    carry_forward_max_days: unknown;
  }>(
    `SELECT id, code, name_en, name_ar, is_paid, annual_entitlement_days, accrual_method,
            carry_forward_max_days
       FROM leave_types WHERE company_id = $1 AND is_active = true ORDER BY code`,
    [companyId],
    tx
  );
  const joinYear = join ? Number(join.slice(0, 4)) : year;
  const openingAsOf = dayOf(emp.opening_as_of);
  // The tracking-start date is the latest of the join, created (Dubai day) and opening
  // as-of dates. Nothing accrues before it and the tracking-start year accrues only from
  // it (carry and in-year balance alike), for types that accrue monthly or carry forward.
  // Leave earned before go-live is unknown to the system: enter it as an explicit
  // encashment on the final settlement. Entitlement-style types (annual method, no carry,
  // e.g. sick) keep their full yearly grant.
  const trackedType = (t: { accrual_method: string; carry_forward_max_days: unknown }): boolean =>
    t.accrual_method === "monthly" || num(t.carry_forward_max_days) > 0;
  const createdDay = dayOf(emp.created_day);
  const trackingDate = [join, createdDay, openingAsOf].reduce<string | null>(
    (a, d) => (d && (!a || d > a) ? d : a),
    null
  );
  const trackingStart = trackingDate ? Number(trackingDate.slice(0, 4)) : joinYear;
  const fromYear = Math.min(trackingStart, year);
  const requests = await q<{
    leave_type_id: string;
    status: string;
    start_date: unknown;
    end_date: unknown;
    days: unknown;
  }>(
    `SELECT leave_type_id, status, start_date, end_date, days FROM leave_requests
      WHERE company_id = $1 AND employee_id = $2 AND status IN ('approved', 'pending')
        AND start_date <= $4::date AND end_date >= $3::date`,
    [companyId, employeeId, `${fromYear}-01-01`, yearEnd],
    tx
  );
  const reqRows = requests.flatMap((r) => {
    const rs = dayOf(r.start_date);
    const re = dayOf(r.end_date);
    return rs && re
      ? [{ typeId: r.leave_type_id, status: r.status, rs, re, days: num(r.days) }]
      : [];
  });
  // Days of a request that fall in calendar year y (a request spanning New Year is
  // prorated, so its days are counted once across the two years).
  // `from` (tracked types, for the tracking-start year and any earlier year) drops days before
  // the tracking date, matching accrual, which starts there; for an earlier year nothing counts.
  const daysInYear = (
    typeId: string,
    status: string,
    y: number,
    from: string | null = null
  ): number => {
    let total = 0;
    const lo = from && from > `${y}-01-01` ? from : `${y}-01-01`;
    for (const r of reqRows) {
      if (r.typeId !== typeId || r.status !== status) continue;
      const span = daysBetween(utcDate(r.rs), utcDate(r.re)) + 1;
      const ov = overlapDays(r.rs, r.re, lo, `${y}-12-31`);
      if (ov > 0) total += (r.days * ov) / span;
    }
    return round2(total);
  };
  const carriedIn = (t: (typeof types)[number]): number => {
    const cap = num(t.carry_forward_max_days);
    if (!join || cap <= 0 || t.accrual_method === "none") return 0;
    const entitlement = num(t.annual_entitlement_days);
    let carry = 0;
    for (let y = trackingStart; y < year; y++) {
      const accrued = accruedInYear(
        t.accrual_method,
        entitlement,
        join,
        `${y}-12-31`,
        y === trackingStart ? trackingDate : null
      );
      const taken = daysInYear(t.id, "approved", y, y === trackingStart ? trackingDate : null);
      carry = round2(Math.min(cap, Math.max(0, accrued + carry - taken)));
    }
    return carry;
  };

  return types.map((t) => {
    const entitlement = num(t.annual_entitlement_days);
    // Same cut for accrual, taken and pending: nothing before the tracking date counts.
    const trackFrom = year <= trackingStart && trackedType(t) ? trackingDate : null;
    const accrued = accruedInYear(t.accrual_method, entitlement, join, asOf, trackFrom);
    const carried = carriedIn(t);
    const takenDays = daysInYear(t.id, "approved", year, trackFrom);
    const pendingDays = daysInYear(t.id, "pending", year, trackFrom);
    return {
      leaveTypeId: t.id,
      code: t.code,
      nameEn: t.name_en,
      nameAr: t.name_ar,
      isPaid: t.is_paid,
      accrualMethod: t.accrual_method,
      entitlementDays: entitlement,
      accruedDays: accrued,
      carriedInDays: carried,
      takenDays,
      pendingDays,
      balanceDays: t.accrual_method === "none" ? 0 : round2(accrued + carried - takenDays),
    };
  });
}

/** Total approved unpaid-leave days between two dates (service-length exclusion). */
export async function unpaidLeaveDaysBetween(
  companyId: string,
  employeeId: string,
  start: string,
  end: string,
  tx?: LedgerTx
): Promise<number> {
  const m = await leaveDaysInRange(companyId, start, end, tx, employeeId);
  return m.get(employeeId)?.unpaid ?? 0;
}
