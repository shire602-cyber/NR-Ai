// Read-only queries and the pure correction plan for scripts/ops/t696-debit-note-vat-audit.ts
// (T-696 / T-697). No top-level side effects and no server imports, so tests/db and tests/unit can
// run them against the harness database.
//
// Background: before T-615 a supplier debit note issued by a company that is NOT VAT registered
// still credited Input VAT (1050) (reversing VAT the company never recovered) instead of crediting
// the VAT back to the cost lines. Every query filters company_id on every join.
//
// Since T-615 a note linked to a bill mirrors how that bill actually posted (bill-payment.service
// createDebitNote): a bill that debited 1050 while the company was registered legitimately gets a
// note that credits 1050 even if the company is "Non-registered" today. Those notes are listed in
// their own section ("bill_recovered") and never planned or applied.
import { CONTROL_ACCOUNT_CODES } from "../../shared/control-accounts";
import { allocate, fromFils, sumFils } from "../../shared/money";
import { DEBIT_NOTE_VAT_FIX_SOURCE } from "../../server/services/debit-note-vat";
import { isVatRegistered } from "../../shared/vat-registration";

export type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

/** Source of the correcting entry (free text column; the kernel imposes no enum). */
export const CORRECTION_SOURCE = DEBIT_NOTE_VAT_FIX_SOURCE;
export const correctionKey = (noteId: string) => `t696_vendor_debit_note_vat:${noteId}`;

/** SQL twin of shared/vat-registration.ts isVatRegistered: "Non-registered" (case/space-insensitive). */
const NOT_REGISTERED_SQL = `LOWER(TRIM(COALESCE(c.tax_registration_type, ''))) = 'non-registered'`;
/** Input VAT accounts exactly as bill-payment.service finds them (is_vat_account + vat_type). */
const INPUT_VAT_ACCOUNT_SQL = (alias: string) =>
  `${alias}.is_vat_account IS TRUE AND ${alias}.vat_type = 'input'`;
/**
 * T-770: a stand-alone note records at posting whether input VAT was recoverable
 * (vat_registered_at_posting). A snapshot of true is never an error, whatever the company is now;
 * a snapshot of false is the unregistered case. NULL (legacy rows, or notes linked to a bill) keeps
 * the old rule, which reads the company's current registration.
 */
const SNAPSHOT_NOT_REGISTERED_SQL = `(n.vat_registered_at_posting = FALSE
  OR (n.vat_registered_at_posting IS NULL AND ${NOT_REGISTERED_SQL}))`;
const BILL_RECOVERED_SQL = `(b.input_fils > 0 OR b.output_fils > 0)`;

/**
 * One row per posted debit note with a net input-VAT credit still uncorrected. `$1` is an optional
 * company id (NULL = every company); `$2` selects the section:
 *  - 'unregistered' (T-696): company is Non-registered and the note is stand-alone or its bill's
 *    live entry carries no VAT;
 *  - 'bill_recovered': company is Non-registered now but the linked bill's live entry did carry VAT
 *    (note correctly mirrors it: review only);
 *  - 'dated' (T-697): company is registered now, the note predates tax_registration_date.
 */
export const AUDIT_SQL = `
SELECT c.id AS company_id, c.name AS company_name, c.tax_registration_type, c.trn_vat_number,
       n.id AS note_id, n.debit_note_number, n.note_date::text AS note_date, n.status AS note_status,
       n.bill_id, n.vat_registered_at_posting,
       je.id AS entry_id, ((je.date + interval '4 hours')::date)::text AS entry_date,
       x.vat_fils, COALESCE(fix.fixed_fils, 0) AS corrected_fils
  FROM vendor_debit_notes n
  JOIN companies c ON c.id = n.company_id
  JOIN journal_entries je ON je.company_id = n.company_id
   AND je.source = 'vendor_debit_note' AND je.source_id = n.id
   AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL AND je.reversed_entry_id IS NULL
  CROSS JOIN LATERAL (
    SELECT COALESCE(SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100)), 0)::bigint AS vat_fils
      FROM journal_lines jl
      JOIN accounts acc ON acc.id = jl.account_id AND acc.company_id = je.company_id
       AND ${INPUT_VAT_ACCOUNT_SQL("acc")}
     WHERE jl.entry_id = je.id
  ) x
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(ROUND(fl.debit * 100) - ROUND(fl.credit * 100)), 0)::bigint AS fixed_fils
      FROM journal_entries fe
      JOIN journal_lines fl ON fl.entry_id = fe.id
      JOIN accounts fa ON fa.id = fl.account_id AND fa.company_id = fe.company_id
       AND ${INPUT_VAT_ACCOUNT_SQL("fa")}
     WHERE fe.company_id = n.company_id AND fe.source = '${CORRECTION_SOURCE}' AND fe.source_id = n.id
       AND fe.status = 'posted' AND fe.reversed_by_entry_id IS NULL
  ) fix ON TRUE
  LEFT JOIN LATERAL (
    SELECT COALESCE(SUM(CASE WHEN ba.vat_type = 'input' THEN ROUND(bl.debit * 100) - ROUND(bl.credit * 100) END), 0)::bigint AS input_fils,
           COALESCE(SUM(CASE WHEN ba.vat_type = 'output' THEN ROUND(bl.credit * 100) - ROUND(bl.debit * 100) END), 0)::bigint AS output_fils
      FROM journal_entries be
      LEFT JOIN journal_lines bl ON bl.entry_id = be.id
      LEFT JOIN accounts ba ON ba.id = bl.account_id AND ba.company_id = be.company_id AND ba.is_vat_account IS TRUE
     WHERE be.company_id = n.company_id AND be.source = 'bill' AND be.source_id = n.bill_id
       AND be.status = 'posted' AND be.reversed_by_entry_id IS NULL
     GROUP BY be.id
     ORDER BY be.created_at DESC
     LIMIT 1
  ) b ON n.bill_id IS NOT NULL
 WHERE n.status <> 'void'
   AND ($1::uuid IS NULL OR n.company_id = $1::uuid)
   AND x.vat_fils > 0
   AND (
     ($2::text = 'unregistered' AND ${SNAPSHOT_NOT_REGISTERED_SQL}
        AND (n.bill_id IS NULL OR b.input_fils IS NULL OR NOT ${BILL_RECOVERED_SQL}))
     OR ($2::text = 'bill_recovered' AND ${SNAPSHOT_NOT_REGISTERED_SQL}
        AND n.bill_id IS NOT NULL AND b.input_fils IS NOT NULL AND ${BILL_RECOVERED_SQL})
     OR ($2::text = 'dated' AND n.vat_registered_at_posting IS NULL AND NOT (${NOT_REGISTERED_SQL})
         AND c.tax_registration_date IS NOT NULL AND n.note_date < c.tax_registration_date)
   )
 ORDER BY c.id, n.note_date, n.debit_note_number, n.id`;

/**
 * Net input-VAT credit per account for one note: the note's live entry minus any live correction
 * (credit minus debit across both). `$1` company, `$2` note id.
 */
export const VAT_LINES_SQL = `
SELECT a.id AS account_id, a.code,
       SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100))::bigint AS net_fils
  FROM journal_entries je
  JOIN journal_lines jl ON jl.entry_id = je.id
  JOIN accounts a ON a.id = jl.account_id AND a.company_id = je.company_id
   AND ${INPUT_VAT_ACCOUNT_SQL("a")}
 WHERE je.company_id = $1 AND je.source_id = $2 AND je.status = 'posted'
   AND je.reversed_by_entry_id IS NULL AND je.reversed_entry_id IS NULL
   AND je.source IN ('vendor_debit_note', '${CORRECTION_SOURCE}')
 GROUP BY a.id, a.code
HAVING SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100)) > 0
 ORDER BY a.code, a.id`;

/**
 * Lines of one entry that credited a cost / asset account (net credit, not an input VAT account),
 * flagged when the account is a control account (the kernel refuses an ordinary posting there:
 * CONTROL_ACCOUNT_CODES, an inventory account of a product, or a child of one) or the cost account
 * of a fixed asset (a credit there must re-cost the asset, which only the bill service does).
 * `$1` entry, `$2` company, `$3` control account codes.
 */
export const COST_LINES_SQL = `
WITH RECURSIVE lines AS (
  SELECT a.id, a.code, a.name_en,
         (SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100)))::bigint AS credit_fils
    FROM journal_entries je
    JOIN journal_lines jl ON jl.entry_id = je.id
    JOIN accounts a ON a.id = jl.account_id AND a.company_id = je.company_id
   WHERE je.id = $1 AND je.company_id = $2 AND NOT (${INPUT_VAT_ACCOUNT_SQL("a")})
   GROUP BY a.id, a.code, a.name_en
  HAVING SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100)) > 0
), chain AS (
  SELECT l.id AS leaf, a.id, a.parent_id, a.code, 0 AS depth
    FROM lines l JOIN accounts a ON a.id = l.id AND a.company_id = $2
  UNION ALL
  SELECT c.leaf, p.id, p.parent_id, p.code, c.depth + 1
    FROM chain c JOIN accounts p ON p.id = c.parent_id AND p.company_id = $2
   WHERE c.depth < 8
)
SELECT l.id AS account_id, l.code, l.name_en, l.credit_fils,
       (EXISTS (SELECT 1 FROM chain c WHERE c.leaf = l.id AND c.code = ANY($3::text[]))
         OR EXISTS (SELECT 1 FROM products pr WHERE pr.company_id = $2 AND pr.inventory_account_id = l.id)
       ) AS is_control,
       EXISTS (SELECT 1 FROM fixed_assets fx WHERE fx.company_id = $2 AND fx.cost_account_id = l.id) AS is_asset
  FROM lines l
 ORDER BY l.code, l.id`;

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
  isControl: boolean;
  isAsset: boolean;
}

export interface VatLine {
  accountId: string;
  code: string;
  fils: number;
}

export interface AuditNote {
  companyId: string;
  companyName: string;
  noteId: string;
  number: string;
  noteDate: string;
  billId: string | null;
  entryId: string;
  entryDate: string;
  /** Net input-VAT credit still on the books, per input VAT account. */
  vatLines: VatLine[];
  /** Total of `vatLines`. */
  vat1050Fils: number;
  correctedFils: number;
  costLines: CostLine[];
  /** Why this note must be handled by hand (planned but never applied), or null. */
  reviewReason: string | null;
}

export interface CompanyGroup {
  companyId: string;
  companyName: string;
  noteCount: number;
  totalFils: number;
  totalAed: string;
  notes: AuditNote[];
}

export type Section = "unregistered" | "bill_recovered" | "dated";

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
    // T-770: the posting-time snapshot, when present, decides over the company's current setting.
    const snapshot = r.vat_registered_at_posting as boolean | null;
    if (section !== "dated" && (snapshot === null ? registered : snapshot)) continue;
    const vat = await q.query(VAT_LINES_SQL, [r.company_id, r.note_id]);
    const vatLines: VatLine[] = vat.rows.map((l) => ({
      accountId: l.account_id,
      code: l.code,
      fils: Number(l.net_fils),
    }));
    const net = sumFils(vatLines.map((l) => l.fils));
    if (net <= 0) continue;
    const cost = await q.query(COST_LINES_SQL, [
      r.entry_id,
      r.company_id,
      Object.keys(CONTROL_ACCOUNT_CODES),
    ]);
    const out1 = await q.query(OUTPUT_VAT_SQL, [r.entry_id, r.company_id]);
    const costLines: CostLine[] = cost.rows.map((l) => ({
      accountId: l.account_id,
      code: l.code,
      name: l.name_en,
      creditFils: Number(l.credit_fils),
      isControl: l.is_control === true,
      isAsset: l.is_asset === true,
    }));
    const control = costLines.find((l) => l.isControl);
    const asset = costLines.find((l) => l.isAsset);
    const reviewReason =
      section === "bill_recovered"
        ? "bill recovered VAT: the note correctly mirrors it, review only"
        : section === "dated"
          ? "T-697: registration-date question, list only"
          : Number(out1.rows[0]?.n ?? 0) > 0
            ? "reverse-charge lines present: review by hand"
            : control
              ? `cost line ${control.code} is a control / inventory account: review by hand`
              : asset
                ? `cost line ${asset.code} is a fixed-asset cost account (asset must be re-costed): review by hand`
                : null;
    out.push({
      companyId: r.company_id,
      companyName: r.company_name,
      noteId: r.note_id,
      number: r.debit_note_number,
      noteDate: String(r.note_date).slice(0, 10),
      billId: r.bill_id ?? null,
      entryId: r.entry_id,
      entryDate: String(r.entry_date).slice(0, 10),
      vatLines,
      vat1050Fils: net,
      correctedFils: Number(r.corrected_fils),
      costLines,
      reviewReason,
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
  /** Proposed lines; shown even for a review note, but apply only posts when `skipReason` is unset. */
  lines: PlannedLine[] | null;
  idempotencyKey: string;
  skipReason?: string;
}

/**
 * Dr each input VAT account by its net credit / Cr each cost account pro rata to what the note
 * credited it (largest remainder, so the credits add back exactly). Pure. A note that needs a
 * human (reverse charge, control / asset cost line, bill recovered VAT, T-697) still gets its
 * proposed lines for the adviser, but carries a `skipReason` so apply never posts it.
 */
export function planCorrection(note: AuditNote): CorrectionPlan {
  const base = {
    noteId: note.noteId,
    number: note.number,
    date: note.entryDate,
    idempotencyKey: correctionKey(note.noteId),
  };
  if (note.costLines.length === 0 || note.vatLines.length === 0) {
    return { ...base, lines: null, skipReason: "no cost line to credit: review by hand" };
  }
  const shares = allocate(
    note.vat1050Fils,
    note.costLines.map((l) => l.creditFils)
  );
  const lines: PlannedLine[] = [
    ...note.vatLines.map((v) => ({ accountId: v.accountId, code: v.code, debitFils: v.fils })),
    ...note.costLines
      .map((l, i) => ({ accountId: l.accountId, code: l.code, creditFils: shares[i] }))
      .filter((l) => l.creditFils > 0),
  ];
  return note.reviewReason ? { ...base, lines, skipReason: note.reviewReason } : { ...base, lines };
}
