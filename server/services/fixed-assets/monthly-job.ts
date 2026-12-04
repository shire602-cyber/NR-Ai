/**
 * WQ3 (9.11): the scheduled monthly depreciation job `fixedAssets.monthlyDepreciation`.
 *
 * Runs daily (cheap and idempotent) and, for every company with active assets, depreciates every
 * due month up to the last month that has fully ended (T-243: a skipped month is caught up,
 * oldest first; a month posted late, after later months exist, is computed from the current NBV,
 * so a declining-balance charge for it differs from posting in order) through the SAME service as
 * the manual run (`runDepreciation` -> `depreciateInTx` -> the ledger kernel), so every E2 / D2 / C2 rule
 * holds unchanged:
 *   - never a future-dated entry (a month is depreciated only after it ends);
 *   - never after disposal (only `active` assets are charged; a disposed asset is skipped);
 *   - one charge per asset and month (depreciation_schedules unique key + the kernel
 *     idempotency key), so a second run posts nothing;
 *   - a locked month (a month lock, a "through" close or a closed fiscal year) is skipped per asset
 *     and the open months after it are still charged; the skipped months are reported as
 *     `skippedLockedMonths` (status period_locked). Nothing is remembered between runs: the owed
 *     months are re-derived from depreciation_schedules, so a locked month is reported on every
 *     run until it is posted (the period is unlocked) or leaves the 12-month window.
 * Window per asset (`catch-up-window.ts`): from the Dubai creation month (not before the purchase
 * month) to the last ended month, never more than 12 months back; every month in it without a
 * schedule row is owed.
 *
 * Automations: the job is registered in the platform job registry under its name and listed as
 * the WQ7 automation `monthlyDepreciation` (server/platform/company-automations.ts). The per-company
 * switch `automations.isEnabled(companyId, jobName)` is respected and each company's run is
 * recorded through `automations.recordRun` (last run, result, "n assets depreciated", months).
 */
import { membershipInForceRaw } from "../firm/link-window";
import { pool } from "../../db";
import { toFils } from "../../../shared/money";
import { isNonDepreciableCategory } from "../../../shared/validators/fixed-assets";
import { createLogger } from "../../config/logger";
import { todayIso } from "../../ledger/normalize";
import { has, resolve } from "../../platform/service-registry";
import { listJobs, registerJob } from "../../platform/job-registry";
import { automationEnabled as companyAutomationEnabled } from "../../platform/company-automations";
import { isPeriodLocked } from "../period-lock.service";
import {
  assetFloor,
  assetWindowStart,
  dueMonths,
  monthFromIndex,
  monthIndex,
} from "./catch-up-window";
import { depreciationPeriodEnd, lastEndedMonth, runDepreciation } from "./index";

const log = createLogger("fixed-assets-job");

export const MONTHLY_DEPRECIATION_JOB = "fixedAssets.monthlyDepreciation";

export type AutomationEnabledFn = (companyId: string, jobName: string) => Promise<boolean>;

export interface CompanyDepreciationRun {
  companyId: string;
  /** The last ended month (the newest month this run may charge). */
  period: { year: number; month: number };
  status: "posted" | "nothing_due" | "period_locked" | "disabled" | "no_actor" | "failed";
  posted: number;
  skipped: number;
  /** Months (YYYY-MM) that had at least one charge posted, oldest first. */
  months: string[];
  /** The locked month (YYYY-MM) the company stopped at, if any. */
  lockedMonth?: string;
  /** Locked months skipped per asset (period_locked); post these by hand if they are owed. */
  skippedLockedMonths?: Array<{ assetId: string; months: string[] }>;
  /**
   * Owed months (no schedule row) older than the 12-month catch-up window: the job never posts
   * them, so they are counted here every run for an accountant to post by hand.
   */
  beyondWindowMonths?: Array<{ assetId: string; count: number; oldest: string }>;
  error?: string;
}

async function automationEnabled(companyId: string): Promise<boolean> {
  try {
    if (!has("automations.isEnabled")) {
      return await companyAutomationEnabled("monthlyDepreciation", companyId);
    }
    return await resolve<AutomationEnabledFn>("automations.isEnabled")(
      companyId,
      MONTHLY_DEPRECIATION_JOB
    );
  } catch (err) {
    log.warn({ companyId, err: (err as Error).message }, "automation switch lookup failed");
    return false;
  }
}

export type AutomationRecordRunFn = (
  companyId: string,
  jobName: string,
  status: "ok" | "failed",
  summary?: Record<string, unknown> | null,
  error?: string | null
) => Promise<void>;

/** Record the company's run on the Automations page when the service is there (never throws). */
async function recordRun(run: CompanyDepreciationRun): Promise<void> {
  if (!has("automations.recordRun")) return;
  try {
    await resolve<AutomationRecordRunFn>("automations.recordRun")(
      run.companyId,
      MONTHLY_DEPRECIATION_JOB,
      run.status === "failed" ? "failed" : "ok",
      {
        depreciated: run.posted,
        months: run.months,
        lockedMonth: run.lockedMonth ?? null,
        skippedLockedMonths: run.skippedLockedMonths ?? [],
        beyondWindowMonths: run.beyondWindowMonths ?? [],
      },
      run.error ?? null
    );
  } catch (err) {
    log.warn(
      { companyId: run.companyId, err: (err as Error).message },
      "automation run not recorded"
    );
  }
}

/** The user the job posts as: the company owner, else its earliest member. */
async function jobActor(companyId: string): Promise<string | null> {
  const { rows } = await pool.query(
    `SELECT user_id FROM company_users cu WHERE company_id = $1 AND ${membershipInForceRaw("cu")}
      ORDER BY (role = 'owner') DESC, created_at ASC LIMIT 1`,
    [companyId]
  );
  return (rows[0] as { user_id?: string } | undefined)?.user_id ?? null;
}

interface WindowRow {
  id: string;
  company_id: string;
  category: string;
  is_depreciable: boolean | null;
  useful_life_years: number | null;
  purchase_cost: string;
  salvage_value: string | null;
  revaluation_surplus: string | null;
  impairment_loss: string | null;
  accumulated_depreciation: string | null;
  sched_idxs: number[] | null;
  created_idx: number | null;
  is_opening: boolean | null;
  purchase_idx: number;
}

/** Mirrors the skip rules of depreciateInTx / depreciationFor that do not depend on the month. */
function canBeCharged(r: WindowRow): boolean {
  if (r.is_depreciable === false || isNonDepreciableCategory(r.category)) return false;
  if (!r.useful_life_years || r.useful_life_years <= 0) return false;
  const f = (v: string | null) => toFils(v ?? "0");
  const carrying =
    f(r.purchase_cost) +
    f(r.revaluation_surplus) -
    f(r.accumulated_depreciation) -
    f(r.impairment_loss);
  return carrying - f(r.salvage_value) > 0;
}

/**
 * Depreciate every due month up to the last ended one, for every company with active assets (or
 * the given ones). `runDepreciation` is company-wide per month, so the loop runs month by month
 * from the company's earliest asset window and passes only the assets whose own window has
 * started; its per-asset rules (ALREADY_DEPRECIATED, acquisition date, capitalised) stay in force.
 */
export async function runMonthlyDepreciation(
  opts: { today?: string; companyIds?: string[] } = {}
): Promise<CompanyDepreciationRun[]> {
  const today = opts.today ?? todayIso();
  const period = lastEndedMonth(today);
  const lastEndedIdx = monthIndex(period.year, period.month);
  const { rows } = await pool.query(
    `SELECT fa.id, fa.company_id, fa.category, fa.is_depreciable, fa.useful_life_years,
            fa.purchase_cost::text, fa.salvage_value::text, fa.revaluation_surplus::text,
            fa.impairment_loss::text, fa.accumulated_depreciation::text,
            (SELECT COALESCE(array_agg(ds.period_year * 12 + ds.period_month - 1), '{}')
               FROM depreciation_schedules ds WHERE ds.asset_id = fa.id)::int[] AS sched_idxs,
            (EXTRACT(YEAR FROM (fa.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dubai') * 12
             + EXTRACT(MONTH FROM (fa.created_at AT TIME ZONE 'UTC') AT TIME ZONE 'Asia/Dubai') - 1)::int
              AS created_idx,
            (EXTRACT(YEAR FROM fa.purchase_date) * 12 + EXTRACT(MONTH FROM fa.purchase_date) - 1)::int
              AS purchase_idx,
            EXISTS (SELECT 1 FROM journal_entries oe
                     WHERE oe.id = fa.capitalization_entry_id AND oe.entry_kind = 'opening')
              AS is_opening
       FROM fixed_assets fa
      WHERE fa.status = 'active' AND fa.disposal_date IS NULL
        AND (fa.capitalization_entry_id IS NOT NULL
             OR (NOT COALESCE(fa.needs_capitalization_je, false) AND EXISTS (
                  SELECT 1 FROM journal_entries je
                   WHERE je.company_id = fa.company_id AND je.source IN ('system', 'fixed_asset')
                     AND je.source_id = fa.id AND je.status = 'posted')))
        AND ($1::uuid[] IS NULL OR fa.company_id = ANY($1::uuid[]))
      ORDER BY fa.company_id, fa.created_at, fa.id`,
    [opts.companyIds ?? null]
  );
  const byCompany = new Map<string, Array<{ id: string; due: Set<number>; beyond: number[] }>>();
  for (const r of rows as WindowRow[]) {
    // Skip what depreciateInTx would skip anyway (land, no life, fully depreciated), so such an
    // asset's old window never makes the loop visit a month for nothing.
    if (!canBeCharged(r)) continue;
    const list = byCompany.get(r.company_id) ?? [];
    // Owed months are re-derived from depreciation_schedules on every run (no stored skip list):
    // each month of the asset's window without a row, so a locked month stays owed.
    const win = {
      createdIdx: r.created_idx ?? r.purchase_idx,
      purchaseIdx: r.purchase_idx,
      lastEndedIdx,
      opening: r.is_opening === true,
    };
    const start = assetWindowStart(win);
    const due = dueMonths(start, lastEndedIdx, r.sched_idxs ?? []);
    // Owed but older than the 12-month window: never posted by the job, reported every run.
    const beyond = dueMonths(assetFloor(win), start - 1, r.sched_idxs ?? []);
    // An asset with nothing owed stays listed so its company still reports "nothing_due".
    list.push({ id: r.id, due: new Set(due), beyond });
    byCompany.set(r.company_id, list);
  }
  const out: CompanyDepreciationRun[] = [];
  for (const [companyId, assets] of byCompany) {
    const base = { companyId, period, posted: 0, skipped: 0, months: [] as string[] };
    if (!(await automationEnabled(companyId))) {
      out.push({ ...base, status: "disabled" });
      continue;
    }
    const actor = await jobActor(companyId);
    if (!actor) {
      out.push({ ...base, status: "no_actor" });
      continue;
    }
    const run: CompanyDepreciationRun = { ...base, status: "nothing_due" };
    // Set before posting so a failed run still reports the months it could not reach.
    const beyondWindow = assets
      .filter((a) => a.beyond.length)
      .map((a) => {
        const o = monthFromIndex(a.beyond[0]);
        return {
          assetId: a.id,
          count: a.beyond.length,
          oldest: `${o.year}-${String(o.month).padStart(2, "0")}`,
        };
      });
    if (beyondWindow.length) run.beyondWindowMonths = beyondWindow;
    try {
      // A locked month is skipped and the open months around it are charged. A skipped month has
      // no schedule row, so the next run finds it owed again and reports it again until it is
      // posted (period unlocked) or ages out of the 12-month window; no state is kept in memory.
      const skipped = new Map<string, string[]>();
      const first = Math.min(...assets.flatMap((a) => [...a.due]));
      for (let idx = first; idx <= lastEndedIdx; idx++) {
        const { year, month } = monthFromIndex(idx);
        const due = assets.filter((a) => a.due.has(idx));
        if (!due.length) continue;
        const periodEnd = depreciationPeriodEnd(year, month);
        if (await isPeriodLocked(companyId, periodEnd)) {
          log.info({ companyId, periodEnd }, "depreciation month locked; skipped");
          run.lockedMonth ??= periodEnd.slice(0, 7);
          for (const a of due) {
            const list = skipped.get(a.id) ?? [];
            list.push(periodEnd.slice(0, 7));
            skipped.set(a.id, list);
          }
          continue;
        }
        const ids = new Set(due.map((a) => a.id));
        const results = await runDepreciation(companyId, year, month, actor, { assetIds: ids });
        const posted = results.filter((r) => !r.skipped).length;
        run.posted += posted;
        run.skipped += results.length - posted;
        if (posted) run.months.push(periodEnd.slice(0, 7));
      }
      if (skipped.size) {
        run.skippedLockedMonths = [...skipped].map(([assetId, months]) => ({ assetId, months }));
      }
      run.status = skipped.size ? "period_locked" : run.posted ? "posted" : "nothing_due";
    } catch (err) {
      // One company's failure (a lock taken mid-run, a missing account) never stops the others.
      log.error({ companyId, err: (err as Error).message }, "monthly depreciation failed");
      run.status = "failed";
      run.error = (err as Error).message;
    }
    out.push(run);
    await recordRun(run);
  }
  return out;
}

/** Register the job once (safe to call on every app build). */
export function registerFixedAssetJobs(): void {
  if (listJobs().some((j) => j.name === MONTHLY_DEPRECIATION_JOB)) return;
  registerJob({
    name: MONTHLY_DEPRECIATION_JOB,
    cron: "43 2 * * *",
    description: "Post depreciation for active fixed assets once each month has ended",
    run: async () => {
      const runs = await runMonthlyDepreciation();
      const posted = runs.reduce((s, r) => s + r.posted, 0);
      if (runs.length) log.info({ companies: runs.length, posted }, "monthly depreciation run");
    },
  });
}
