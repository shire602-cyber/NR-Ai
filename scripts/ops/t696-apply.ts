// APPLY step of scripts/ops/t696-debit-note-vat-audit.ts (T-696). Posts one correcting entry per
// note through the ledger kernel (postJournal inside withLedgerTx). Nothing is deleted: the
// original debit-note entry stays as posted and the correction is a separate entry. Idempotent:
// the entry carries a per-note idempotency key, so a second run replays and writes nothing.
//
// Inside the transaction the note row is locked (FOR UPDATE, company-scoped) and the finding is
// recomputed through the same transaction, so a note voided or corrected since the audit ran is
// skipped instead of posted.
import { sql } from "drizzle-orm";
import { postJournal, withLedgerTx } from "../../server/ledger";
import { ledgerQueryable, rowsOf } from "../../server/ledger/tx";
import type { LedgerTx } from "../../server/ledger/types";
import { recordAudit } from "../../server/services/audit.service";
import {
  CORRECTION_SOURCE,
  findAffectedNotes,
  planCorrection,
  type AuditNote,
  type CorrectionPlan,
} from "./t696-queries";

export interface ApplyResult {
  noteId: string;
  number: string;
  status: "posted" | "already_corrected" | "skipped" | "failed";
  entryId?: string;
  reason?: string;
}

export interface ApplyOptions {
  /**
   * Opt-in: also set vendor_debit_notes.recoverable_vat_amount = 0 in the same transaction, so the
   * VAT engine (which reports a note's recoverable VAT in Box 9/10 from that column) no longer
   * reports input VAT the company never recovered. Adviser decision: see the doc.
   */
  zeroRecoverable?: boolean;
}

/** Set recoverable_vat_amount to 0 (company-scoped) and audit it, in the caller's transaction. */
async function zeroRecoverable(tx: LedgerTx, note: AuditNote, actorId: string): Promise<void> {
  const before = rowsOf<{ r: string }>(
    await tx.execute(
      sql`SELECT recoverable_vat_amount::text AS r FROM vendor_debit_notes
           WHERE id = ${note.noteId} AND company_id = ${note.companyId}`
    )
  )[0]?.r;
  if (before === undefined || Number(before) === 0) return;
  await tx.execute(
    sql`UPDATE vendor_debit_notes SET recoverable_vat_amount = 0
         WHERE id = ${note.noteId} AND company_id = ${note.companyId}`
  );
  await recordAudit({
    userId: actorId,
    companyId: note.companyId,
    action: "debit_note.zero_recoverable_vat",
    entityType: "vendor_debit_note",
    entityId: note.noteId,
    before: { recoverableVatAmount: before },
    after: { recoverableVatAmount: "0", reason: "T-696" },
    required: true,
    tx,
  });
}

export async function applyCorrections(
  items: Array<{ note: AuditNote; plan: CorrectionPlan }>,
  actorId: string,
  opts: ApplyOptions = {}
): Promise<ApplyResult[]> {
  const results: ApplyResult[] = [];
  for (const { note, plan } of items) {
    const base = { noteId: note.noteId, number: note.number };
    if (!plan.lines || plan.skipReason) {
      results.push({ ...base, status: "skipped", reason: plan.skipReason });
      continue;
    }
    try {
      const result = await withLedgerTx(async (tx): Promise<ApplyResult> => {
        const locked = rowsOf<{ status: string }>(
          await tx.execute(
            sql`SELECT status FROM vendor_debit_notes
                 WHERE id = ${note.noteId} AND company_id = ${note.companyId} FOR UPDATE`
          )
        );
        if (!locked[0] || locked[0].status === "void") {
          return { ...base, status: "skipped", reason: "note is void or missing" };
        }
        const fresh = (
          await findAffectedNotes(ledgerQueryable(tx), "unregistered", note.companyId)
        ).find((n) => n.noteId === note.noteId);
        if (!fresh) {
          const done = rowsOf<{ id: string }>(
            await tx.execute(
              sql`SELECT id FROM journal_entries
                   WHERE company_id = ${note.companyId} AND source = ${CORRECTION_SOURCE}
                     AND source_id = ${note.noteId} AND status = 'posted'
                     AND reversed_by_entry_id IS NULL LIMIT 1`
            )
          );
          if (!done[0]) return { ...base, status: "skipped", reason: "no longer affected" };
          if (opts.zeroRecoverable) await zeroRecoverable(tx, note, actorId);
          return { ...base, status: "already_corrected", entryId: done[0].id };
        }
        const freshPlan = planCorrection(fresh);
        if (!freshPlan.lines || freshPlan.skipReason) {
          return { ...base, status: "skipped", reason: freshPlan.skipReason };
        }
        if (JSON.stringify(freshPlan.lines) !== JSON.stringify(plan.lines)) {
          return {
            ...base,
            status: "skipped",
            reason: "note changed since the plan: re-run --plan",
          };
        }
        const { entry, replayed } = await postJournal(
          {
            companyId: note.companyId,
            date: plan.date,
            memo: `T-696: input VAT on debit note ${note.number} moved back to cost (company not VAT registered)`,
            status: "posted",
            source: CORRECTION_SOURCE,
            sourceId: note.noteId,
            idempotencyKey: plan.idempotencyKey,
            reference: note.number,
            allowFutureDate: true,
            lines: plan.lines!.map((l) => ({
              accountId: l.accountId,
              ...(l.debitFils ? { debitFils: l.debitFils } : { creditFils: l.creditFils }),
              ...(l.code === "1050" || l.debitFils ? { systemVat: true } : {}),
            })),
          },
          { actorId, tx }
        );
        if (replayed && entry.reversedByEntryId) {
          return {
            ...base,
            status: "failed",
            entryId: entry.id,
            reason: "earlier correction was reversed, handle manually",
          };
        }
        if (opts.zeroRecoverable) await zeroRecoverable(tx, note, actorId);
        return { ...base, status: replayed ? "already_corrected" : "posted", entryId: entry.id };
      });
      results.push(result);
    } catch (err) {
      // A locked period / filed VAT period refuses the entry: report it, carry on with the rest.
      results.push({
        ...base,
        status: "failed",
        reason: err instanceof Error ? err.message : String(err),
      });
    }
  }
  return results;
}
