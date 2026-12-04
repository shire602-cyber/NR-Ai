/**
 * Recurring and auto-reversing journals (R02-16a).
 *
 *   - journal_templates rows generate an entry on next_run_on and advance by
 *     their frequency (weekly | monthly | quarterly | yearly; "none" runs once).
 *     Each run uses idempotencyKey "template:<id>:<date>", so a re-run of the
 *     same date (two schedulers, a retry) returns the first entry.
 *   - autoReverseDays on a template, or autoReverseOn on a manual entry, sets
 *     journal_entries.auto_reverse_on; the "ledger.autoReverse" job reverses the
 *     entry on that date (today if that period is locked).
 *
 * Both jobs are registered with the platform job registry
 * (server/platform/job-registry.ts) by registerLedgerJobs().
 */
import { and, eq, sql } from "drizzle-orm";
import { journalTemplates, type JournalTemplate } from "../../shared/schema";
import { db } from "../db";
import { AppError } from "../errors";
import { createLogger } from "../config/logger";
import { listJobs, registerJob } from "../platform/job-registry";
import { postJournal, reverseEntry } from "./kernel";
import { parseLedgerDate, todayIso } from "./normalize";
import { addDaysIso, advanceRunDate } from "../../shared/recurrence-date";
import { rowsOf } from "./tx";
import type { PostJournalLineInput, PostJournalResult } from "./types";

const log = createLogger("ledger-jobs");

// Pure date helpers live in shared/recurrence-date.ts; re-exported for existing importers.
export { addDaysIso, advanceRunDate };

interface TemplateLine {
  accountId: string;
  debit?: string | number | null;
  credit?: string | number | null;
  description?: string | null;
  costCenterId?: string | null;
}

/**
 * T-453: the template's anchor day-of-month is the largest day among its posted entries dated on
 * the last day of their month (31 for a template that ran 31 Jan and was clamped to 28 Feb). It
 * only matters when the current run date is itself a month end (see advanceRunDate), so back-dated
 * manual runs, re-dated drafts and edited next-run dates cannot move the schedule. With no such
 * entry the day of `fallbackIso` (the current run date) is used. Company-scoped lookup on
 * idx_journal_entries_company_source.
 */
async function templateAnchorDay(template: JournalTemplate, fallbackIso: string): Promise<number> {
  const res = await db.execute(sql`
    SELECT max(extract(day FROM date))::int AS anchor_day
      FROM journal_entries
     WHERE company_id = ${template.companyId}
       AND source = 'journal_template'
       AND source_id = ${template.id}
       AND date = (date_trunc('month', date) + interval '1 month - 1 day')::date
  `);
  const day = rowsOf<{ anchor_day: number | null }>(res)[0]?.anchor_day;
  return day ?? Number(fallbackIso.slice(8, 10));
}

/** Post one occurrence of a template dated `runDate` (idempotent per date). */
export async function runJournalTemplate(
  template: JournalTemplate,
  runDate: string,
  actorId: string
): Promise<PostJournalResult> {
  const { iso } = parseLedgerDate(runDate, "runDate");
  const lines = (template.lines as TemplateLine[]).map(
    (l): PostJournalLineInput => ({
      accountId: l.accountId,
      debit: l.debit ?? null,
      credit: l.credit ?? null,
      description: l.description ?? null,
      costCenterId: l.costCenterId ?? null,
    })
  );
  const result = await postJournal(
    {
      companyId: template.companyId,
      date: iso,
      memo: template.memo ?? template.name,
      source: "journal_template",
      sourceId: template.id,
      idempotencyKey: `template:${template.id}:${iso}`,
      status: template.postAs === "draft" ? "draft" : "posted",
      autoReverseOn: template.autoReverseDays ? addDaysIso(iso, template.autoReverseDays) : null,
      lines,
    },
    { actorId }
  );
  // A manual run dated before the schedule does not move the schedule back.
  const next =
    template.nextRunOn && iso < template.nextRunOn
      ? template.nextRunOn
      : advanceRunDate(iso, template.frequency, {
          anchorDay: await templateAnchorDay(template, iso),
        });
  const stillActive = !!next && (!template.endOn || next <= template.endOn);
  await db
    .update(journalTemplates)
    .set({
      lastRunOn: iso,
      lastEntryId: result.entry.id,
      nextRunOn: next,
      isActive: template.isActive && stillActive,
      updatedAt: new Date(),
    })
    .where(eq(journalTemplates.id, template.id));
  return result;
}

/**
 * T-329: a skipped occurrence is a fact a human must act on, and company_automation_settings
 * keeps only the last run (500 chars), so write one durable audit row per skip.
 */
async function recordSkipAudit(t: JournalTemplate, skippedDate: string, code: string) {
  const { recordAudit } = await import("../services/audit.service");
  await recordAudit({
    userId: t.createdBy,
    companyId: t.companyId,
    action: "journal.template_occurrence_skipped",
    entityType: "journal_template",
    entityId: t.id,
    extra: { templateName: t.name, skippedDate, lockCode: code },
  });
}

/** Job body: run every due template occurrence up to today (bounded catch-up). */
export async function runDueJournalTemplates(today: string = todayIso()): Promise<number> {
  let posted = 0;
  const due: JournalTemplate[] = await db
    .select()
    .from(journalTemplates)
    .where(
      and(eq(journalTemplates.isActive, true), sql`${journalTemplates.nextRunOn} <= ${today}::date`)
    );
  // WQ7: templates of companies that switched "Recurring journals" off in Automations are skipped.
  const automations = await import("../platform/company-automations");
  const off = await automations.companiesWithAutomationOff("recurringJournals");
  const runs = new Map<string, { posted: number; error: string | null; skips: string[] }>();
  for (const t of due) {
    if (off.has(String(t.companyId))) continue;
    if (!runs.has(t.companyId) && !(await automations.automationWritesAllowed(t.companyId))) {
      off.add(t.companyId);
      continue;
    }
    const run = runs.get(t.companyId) ?? { posted: 0, error: null, skips: [] };
    runs.set(t.companyId, run);
    // T-126: the scheduler posts as the template's creator, so the creator must still hold
    // ledger.post here (demoted, removed or never entitled, e.g. an employee-made template from
    // before T-110). Skip without changing the template: it stays active and due, and posts again
    // only if the creator regains the permission. Nothing re-assigns created_by, so otherwise
    // someone with ledger.post must recreate the template (or pause it).
    const { userHoldsCompanyPermission } = await import("../middleware/companyRolePolicy");
    if (!(await userHoldsCompanyPermission(t.createdBy, t.companyId, "ledger.post"))) {
      run.error = `Template "${t.name}" was not posted: its creator no longer has posting permission (ledger.post) in this company. Recreate the template or pause it`;
      log.warn(
        { templateId: t.id, companyId: t.companyId },
        "journal template skipped: creator lacks ledger.post"
      );
      continue;
    }
    let current: JournalTemplate | undefined = t;
    for (
      let i = 0;
      i < 24 && current?.isActive && current.nextRunOn && current.nextRunOn <= today;
      i++
    ) {
      if (current.endOn && current.nextRunOn > current.endOn) break;
      try {
        await runJournalTemplate(current, current.nextRunOn, current.createdBy);
        posted++;
        run.posted++;
      } catch (err) {
        const code = (err as { code?: string }).code;
        if (code === "PERIOD_LOCKED" || code === "PERIOD_SOFT_LOCKED") {
          // T-329: a locked month must not stall the template forever. Skip this occurrence
          // (nothing is posted into the locked period), move to the next one and tell the user.
          const skipped = current.nextRunOn;
          const next = advanceRunDate(skipped, current.frequency, {
            anchorDay: await templateAnchorDay(current, skipped),
          });
          const stillActive = !!next && (!current.endOn || next <= current.endOn);
          const advanced = await db
            .update(journalTemplates)
            .set({
              nextRunOn: next,
              isActive: current.isActive && stillActive,
              updatedAt: new Date(),
            })
            .where(
              and(
                eq(journalTemplates.id, t.id),
                sql`${journalTemplates.nextRunOn} = ${skipped}::date`
              )
            )
            .returning({ id: journalTemplates.id });
          // Only the runner that actually advanced the template reports and audits the skip, so
          // overlapping runners do not double-audit.
          if (advanced.length > 0) {
            const msg = `Template "${t.name}" was not posted for ${skipped}: that period is locked. The occurrence was skipped; post it manually or reopen the period if it is still needed`;
            run.skips.push(msg);
            await recordSkipAudit(t, skipped, code);
            log.warn(
              { templateId: t.id, companyId: t.companyId, skipped, code },
              "journal template occurrence skipped: period locked"
            );
          }
          [current] = await db.select().from(journalTemplates).where(eq(journalTemplates.id, t.id));
          continue;
        }
        run.error = (err as Error).message;
        log.error({ templateId: t.id, err: (err as Error).message }, "journal template run failed");
        break;
      }
      [current] = await db.select().from(journalTemplates).where(eq(journalTemplates.id, t.id));
    }
  }
  for (const [companyId, run] of runs) {
    // Skip notices and any other failure of the run are kept side by side (T-329).
    // The retryable error goes first so it survives the 500-char cut of last_error.
    const messages = [...(run.error ? [run.error] : []), ...run.skips];
    await automations.recordAutomationRun(
      "recurringJournals",
      companyId,
      messages.length ? "failed" : "ok",
      { posted: run.posted },
      messages.length ? messages.join("; ") : null
    );
  }
  return posted;
}

/**
 * L8 (A4): an accrual posted with an auto-reverse date that has already arrived (a back-dated
 * accrual) is reversed straight away, on its planned date (today when that period is locked),
 * instead of waiting for the next 01:27 job, so reports in between never show it unreversed.
 * Returns the reversal entry id, or null when nothing was due.
 */
export async function reverseIfAutoReverseDue(
  entryId: string,
  actorId: string,
  today: string = todayIso()
): Promise<string | null> {
  const res = await db.execute(sql`
    SELECT id, company_id, to_char(auto_reverse_on, 'YYYY-MM-DD') AS on_date
      FROM journal_entries
     WHERE id = ${entryId} AND auto_reverse_on IS NOT NULL AND auto_reverse_on <= ${today}::date
       AND status = 'posted' AND reversed_by_entry_id IS NULL AND entry_kind <> 'reversal'
  `);
  const row = rowsOf<{ id: string; company_id: string; on_date: string }>(res)[0];
  if (!row) return null;
  const ctx = { actorId, companyId: row.company_id };
  const reason = "Automatic reversal (accrual)";
  try {
    return (await reverseEntry(row.id, { date: row.on_date, reason }, ctx)).reversal.id;
  } catch (err) {
    if (!(err instanceof AppError) || err.statusCode !== 403) throw err;
    return (await reverseEntry(row.id, { date: today, reason }, ctx)).reversal.id;
  }
}

/** Job body: reverse posted entries whose auto_reverse_on has arrived. */
export async function runDueAutoReversals(today: string = todayIso()): Promise<number> {
  const res = await db.execute(sql`
    SELECT id, company_id, created_by, to_char(auto_reverse_on, 'YYYY-MM-DD') AS on_date
      FROM journal_entries
     WHERE auto_reverse_on IS NOT NULL AND auto_reverse_on <= ${today}::date
       AND status = 'posted' AND reversed_by_entry_id IS NULL AND entry_kind <> 'reversal'
     ORDER BY auto_reverse_on
     LIMIT 500
  `);
  let reversed = 0;
  for (const row of rowsOf<{ id: string; company_id: string; created_by: string; on_date: string }>(
    res
  )) {
    const ctx = { actorId: row.created_by, companyId: row.company_id };
    const reason = "Automatic reversal (accrual)";
    try {
      try {
        await reverseEntry(row.id, { date: row.on_date, reason }, ctx);
      } catch (err) {
        // Period of the planned date is locked: reverse today instead.
        if (!(err instanceof AppError) || err.statusCode !== 403) throw err;
        await reverseEntry(row.id, { date: today, reason }, ctx);
      }
      reversed++;
    } catch (err) {
      const code = (err as { code?: string }).code;
      if (code !== "ALREADY_REVERSED") {
        log.error({ entryId: row.id, err: (err as Error).message }, "auto-reversal failed");
      }
    }
  }
  return reversed;
}

/** Register the ledger jobs once (safe to call on every app build). */
export function registerLedgerJobs(): void {
  const names = new Set(listJobs().map((j) => j.name));
  if (!names.has("ledger.recurringJournals")) {
    registerJob({
      name: "ledger.recurringJournals",
      cron: "17 1 * * *",
      description: "Post due recurring journal templates",
      run: async () => {
        await runDueJournalTemplates();
      },
    });
  }
  if (!names.has("ledger.autoReverse")) {
    registerJob({
      name: "ledger.autoReverse",
      cron: "27 1 * * *",
      description: "Reverse accruals whose auto-reverse date has arrived",
      run: async () => {
        await runDueAutoReversals();
      },
    });
  }
}
