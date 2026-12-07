// Read-only queries and the pure correction plan for scripts/ops/t696-debit-note-vat-audit.ts
// (T-696 / T-697). No top-level side effects and no server imports, so tests/db and tests/unit can
// run them against the harness database.
//
// Background: before T-615 a supplier debit note issued by a company that is NOT VAT registered
// still credited Input VAT 1050 (reversing VAT the company never recovered) instead of crediting
// the VAT back to the cost lines. Every query filters company_id on every join.
import { allocate, fromFils, sumFils } from "../../shared/money";
import { isVatRegistered } from "../../shared/vat-registration";

export type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/** Source of the correcting entry (free text column; the kernel imposes no enum). */
export const CORRECTION_SOURCE = "vendor_debit_note_vat_fix";
export const correctionKey = (noteId: string) => `t696_vendor_debit_note_vat:${noteId}`;

/** SQL twin of shared/vat-registration.ts isVatRegistered: "Non-registered" (case/space-insensitive). */
const NOT_REGISTERED_SQL = `LOWER(TRIM(COALESCE(c.tax_registration_type, ''))) = 'non-registered'`;

/**
 * One row per posted debit note with a net 1050 credit still uncorrected. `$1` is an optional
 * company id (NULL = every company); `$2` selects the section: 'unregistered' (T-696) or
 * 'dated' (T-697: company is registered now, the note predates tax_registration_date).
 */
export const AUDIT_SQL = `
SELECT c.id AS company_id, c.name AS company_name, c.tax_registration_type, c.trn_vat_number,
       n.id AS note_id, n.debit_note_number, n.note_date::text AS note_date, n.status AS note_status,
       je.id AS entry_id, ((je.date + interval '4 hours')::date)::text AS entry_date,
       acc.id AS vat_account_id,
       x.vat_fils, COALESCE(fix.fixed_fils, 0) AS corrected_fils
  FROM vendor_debit_notes n
  JOIN companies c ON c.id = n.company_id
  JOIN journal_entries je ON je.company_id = n.company_id
   AND je.source = 'vendor_debit_note' AND je.source_id = n.id
   AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL AND je.reversed_entry_id IS NULL
  JOIN accounts acc ON acc.company_id = n.company_id AND acc.code = '1050'
  CROSS JOIN LATERAL (
    SELECT COALESCE(SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100)), 0)::bigint AS vat_fils
      FROM journal_lines jl WHERE jl.entry_id = je.id AND jl.account_id = acc.id
  ) x
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(ROUND(fl.debit * 100) - ROUND(fl.credit * 100)), 0)::bigint AS fixed_fils
      FROM journal_entries fe
      JOIN journal_lines fl ON fl.entry_id = fe.id AND fl.account_id = acc.id
     WHERE fe.company_id = n.company_id AND fe.source = '${CORRECTION_SOURCE}' AND fe.source_id = n.id
       AND fe.status = 'posted' AND fe.reversed_by_entry_id IS NULL
  ) fix ON TRUE
 WHERE n.status <> 'void'
   AND ($1::uuid IS NULL OR n.company_id = $1::uuid)
   AND x.vat_fils > 0
   AND (
     ($2::text = 'unregistered' AND ${NOT_REGISTERED_SQL})
     OR ($2::text = 'dated' AND NOT (${NOT_REGISTERED_SQL})
         AND c.tax_registration_date IS NOT NULL AND n.note_date < c.tax_registration_date)
   )
 ORDER BY c.id, n.note_date, n.debit_note_number, n.id`;

/** Lines of one entry that credited a cost / asset account (net credit, other than 1050). */
export const COST_LINES_SQL = `
SELECT a.id AS account_id, a.code, a.name_en,
       (SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100)))::bigint AS credit_fils
  FROM journal_entries je
  JOIN journal_lines jl ON jl.entry_id = je.id
  JOIN accounts a ON a.id = jl.account_id AND a.company_id = je.company_id
 WHERE je.id = $1 AND je.company_id = $2 AND a.code <> '1050'
 GROUP BY a.id, a.code, a.name_en
HAVING SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100)) > 0
 ORDER BY a.code, a.id`;

/** Output-VAT debits on the entry (reverse-charge notes): a human must look at those. */
export const OUTPUT_VAT_SQL = `
SELECT COUNT(*)::int AS n
  FROM journal_entries je
  JOIN journal_lines jl ON jl.entry_id = je.id
  JOIN accounts a ON a.id = jl.account_id AND a.company_id = je.company_id
 WHERE je.id = $1 AND je.company_id = $2 AND a.vat_type = 'output'`;

export interface CostLine {
  accountId: string;
  code: string;
  name: string;
  creditFils: number;
}

export interface AuditNote {
  companyId: string;
  companyName: string;
  noteId: string;
  number: string;
  noteDate: string;
  entryId: string;
  entryDate: string;
  vatAccountId: string;
  /** Net 1050 credit still on the books for this note (credit minus earlier corrections). */
  vat1050Fils: number;
  correctedFils: number;
  costLines: CostLine[];
  /** Reverse-charge (output VAT) lines present: plan it by hand. */
  needsManualReview: boolean;
}

export interface CompanyGroup {
  companyId: string;
  companyName: string;
  noteCount: number;
  totalFils: number;
  totalAed: string;
  notes: AuditNote[];
}

export type Section = "unregistered" | "dated";

export async function findAffectedNotes(
  q: Q,
  section: Section,
  companyId: string | null
): Promise<AuditNote[]> {
  const { rows } = await q.query(AUDIT_SQL, [companyId, section]);
  const out: AuditNote[] = [];
  for (const r of rows) {
    // Defence in depth: the SQL predicate and the app rule must agree.
    const registered = isVatRegistered({
      taxRegistrationType: r.tax_registration_type,
      trnVatNumber: r.trn_vat_number,
    });
    if (section === "unregistered" && registered) continue;
    const net = Number(r.vat_fils) - Number(r.corrected_fils);
    if (net <= 0) continue;
    const cost = await q.query(COST_LINES_SQL, [r.entry_id, r.company_id]);
    const out1 = await q.query(OUTPUT_VAT_SQL, [r.entry_id, r.company_id]);
    out.push({
      companyId: r.company_id,
      companyName: r.company_name,
      noteId: r.note_id,
      number: r.debit_note_number,
      noteDate: String(r.note_date).slice(0, 10),
      entryId: r.entry_id,
      entryDate: String(r.entry_date).slice(0, 10),
      vatAccountId: r.vat_account_id,
      vat1050Fils: net,
      correctedFils: Number(r.corrected_fils),
      costLines: cost.rows.map((l) => ({
        accountId: l.account_id,
        code: l.code,
        name: l.name_en,
        creditFils: Number(l.credit_fils),
      })),
      needsManualReview: Number(out1.rows[0]?.n ?? 0) > 0,
    });
  }
  return out;
}

export function groupByCompany(notes: AuditNote[]): CompanyGroup[] {
  const map = new Map<string, CompanyGroup>();
  for (const n of notes) {
    let g = map.get(n.companyId);
    if (!g) {
      g = {
        companyId: n.companyId,
        companyName: n.companyName,
        noteCount: 0,
        totalFils: 0,
        totalAed: "0.00",
        notes: [],
      };
      map.set(n.companyId, g);
    }
    g.notes.push(n);
  }
  for (const g of map.values()) {
    g.noteCount = g.notes.length;
    g.totalFils = sumFils(g.notes.map((n) => n.vat1050Fils));
    g.totalAed = fromFils(g.totalFils);
  }
  return [...map.values()];
}

export interface PlannedLine {
  accountId: string;
  code: string;
  debitFils?: number;
  creditFils?: number;
}

export interface CorrectionPlan {
  noteId: string;
  number: string;
  date: string;
  /** Null when the note has no cost line to credit (review by hand). */
  lines: PlannedLine[] | null;
  idempotencyKey: string;
  skipReason?: string;
}

/**
 * Dr 1050 X / Cr each cost account pro rata to what the note credited it (largest remainder, so
 * the credits add back to X exactly). Pure.
 */
export function planCorrection(note: AuditNote): CorrectionPlan {
  const base = {
    noteId: note.noteId,
    number: note.number,
    date: note.entryDate,
    idempotencyKey: correctionKey(note.noteId),
  };
  if (note.needsManualReview) {
    return { ...base, lines: null, skipReason: "reverse-charge lines present: review by hand" };
  }
  if (note.costLines.length === 0) {
    return { ...base, lines: null, skipReason: "no cost line to credit: review by hand" };
  }
  const shares = allocate(
    note.vat1050Fils,
    note.costLines.map((l) => l.creditFils)
  );
  return {
    ...base,
    lines: [
      { accountId: note.vatAccountId, code: "1050", debitFils: note.vat1050Fils },
      ...note.costLines
        .map((l, i) => ({ accountId: l.accountId, code: l.code, creditFils: shares[i] }))
        .filter((l) => l.creditFils > 0),
    ],
  };
}
