// APPLY step of scripts/ops/t696-debit-note-vat-audit.ts (T-696). Posts one correcting entry per
// note through the ledger kernel (postJournal inside withLedgerTx). Nothing is deleted or updated:
// the original debit-note entry stays as posted and the correction is a separate entry. Idempotent:
// the entry carries a per-note idempotency key, so a second run replays and writes nothing.
import { postJournal, withLedgerTx } from "../../server/ledger";
import { CORRECTION_SOURCE, type AuditNote, type CorrectionPlan } from "./t696-queries";

export interface ApplyResult {
  noteId: string;
  number: string;
  status: "posted" | "already_corrected" | "skipped" | "failed";
  entryId?: string;
  reason?: string;
}

export async function applyCorrections(
  items: Array<{ note: AuditNote; plan: CorrectionPlan }>,
  actorId: string
): Promise<ApplyResult[]> {
  const results: ApplyResult[] = [];
  for (const { note, plan } of items) {
    const base = { noteId: note.noteId, number: note.number };
    const planned = plan.lines;
    if (!planned) {
      results.push({ ...base, status: "skipped", reason: plan.skipReason });
      continue;
    }
    try {
      const { entry, replayed } = await withLedgerTx((tx) =>
        postJournal(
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
            lines: planned.map((l) => ({
              accountId: l.accountId,
              ...(l.debitFils ? { debitFils: l.debitFils } : { creditFils: l.creditFils }),
              ...(l.code === "1050" ? { systemVat: true } : {}),
            })),
          },
          { actorId, tx }
        )
      );
      results.push({
        ...base,
        status: replayed ? "already_corrected" : "posted",
        entryId: entry.id,
      });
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
