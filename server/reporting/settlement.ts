/**
 * The one settlement rule (D5c): what is still owed on an invoice / vendor bill.
 *
 * It mirrors exactly what posts to the A/R (1040) and A/P (2010) control accounts:
 *
 * Receivables (document currency)
 *   open = max(0, total − settled), settled =
 *     invoice_payments                       (Cr A/R at the invoice rate; any excess went to 2050)
 *   + issued credit-note invoices on it      (Cr A/R up to the open balance; excess went to 2055)
 *   + applied customer credits               (Dr 2055/2050, Cr A/R)
 *   + legacy `credit_notes` rows that were posted but never consolidated into a credit-note
 *     invoice (rows migrated by 0081 are counted once, through their invoice row).
 *   Credit-note documents themselves are never open. Credit that reduced A/R without settling
 *   an invoice (a posted credit-note invoice with no original) is an "unapplied credit".
 *
 * Payables (document currency)
 *   open = max(0, total − Σ bill_payments.amount) — payments, prepayment and vendor-credit
 *   applications, and their negative reversal rows. A vendor debit note debits A/P in full when
 *   it is raised, so its unapplied remainder (total − applications) is an "unapplied credit".
 *
 * Base currency: open × the document's booking rate, rounded to fils per document.
 *
 * Every reader (aging, dashboard, invoice list, statements, portal, reminders, FX exposure,
 * cash forecast, bill summary) builds its SQL from these fragments so they cannot drift.
 * `asOf` is a SQL date expression (e.g. `$2::date`); settlements dated after it are ignored.
 */

export interface SettlementOptions {
  /** SQL expression yielding a date; settlements with a later (Gulf-local) date are ignored. */
  asOf?: string;
}

/** Gulf-local calendar date of a timestamp column (the kernel's date convention). */
export const localDateSql = (col: string) => `((${col} + interval '4 hours')::date)`;

/**
 * T-122: a payment voided on a later day than its own (period locked, or an explicit date) stays
 * in invoice_payments and is offset by a negative row of this method, `reference` = the payment's
 * id, dated like the GL reversal. Sums (settlement) net them out by date; readers that ask "does
 * a live receipt exist" use `liveReceiptSql`.
 */
export const PAYMENT_REVERSAL_METHOD = "payment_reversal";

/**
 * SQL predicate: invoice_payments alias `p` is a receipt that was neither voided nor is itself the
 * negative reversal row. Write-off rows are not excluded (callers filter those by method).
 */
export const liveReceiptSql = (p: string) =>
  `(${p}.method <> '${PAYMENT_REVERSAL_METHOD}' AND NOT EXISTS (
      SELECT 1 FROM invoice_payments rv
       WHERE rv.company_id = ${p}.company_id AND rv.invoice_id = ${p}.invoice_id
         AND rv.method = '${PAYMENT_REVERSAL_METHOD}' AND rv.reference = ${p}.id::text))`;

/**
 * Sargable UAE-date range predicates on a UTC wall-clock `timestamp` column (UAE = UTC+4, no DST).
 * They leave the column unmodified so (company_id, date) can serve the range, and are exactly
 * equivalent to comparing `localDateSql(col)` with the date (a date literal is local midnight):
 *   local >= D  <=>  col >= D - 4h      local < D  <=>  col < D - 4h      local <= D  <=>  col < D + 20h.
 * `date` is a SQL date expression (e.g. `$2::date`); NULL yields NULL. Use only in WHERE; keep
 * `localDateSql` for SELECT / GROUP BY bucketing. T-1042.
 */
export const localDateOnOrAfterSql = (col: string, date: string) =>
  `${col} >= ((${date}) - interval '4 hours')`;
export const localDateBeforeSql = (col: string, date: string) =>
  `${col} < ((${date}) - interval '4 hours')`;
export const localDateOnOrBeforeSql = (col: string, date: string) =>
  `${col} < ((${date}) + interval '20 hours')`;

const upTo = (col: string, opts: SettlementOptions) =>
  opts.asOf ? ` AND ${localDateSql(col)} <= ${opts.asOf}` : "";

/** Invoice statuses that never carry a receivable. */
export const NON_RECEIVABLE_INVOICE_STATUSES = ["draft", "void", "cancelled"] as const;
/** Bill statuses that never carry a payable (not yet approved / posted, or cancelled). */
export const NON_PAYABLE_BILL_STATUSES = [
  "draft",
  "pending",
  "void",
  "cancelled",
  "rejected",
] as const;

const list = (xs: readonly string[]) => xs.map((x) => `'${x}'`).join(", ");

/** SQL predicate: the invoice `i` is an issued document that can carry a receivable. */
export const receivableStatusSql = (i: string) =>
  `${i}.status NOT IN (${list(NON_RECEIVABLE_INVOICE_STATUSES)})`;

/** SQL predicate: the bill `b` is approved (posted) and can carry a payable. */
export const payableStatusSql = (b: string) =>
  `COALESCE(${b}.status, 'pending') NOT IN (${list(NON_PAYABLE_BILL_STATUSES)})`;

/** The settlement components of invoice alias `i`, each a numeric SQL expression. */
export function receivableSettlementPartsSql(i: string, opts: SettlementOptions = {}) {
  return {
    paid: `COALESCE((SELECT SUM(sp.amount) FROM invoice_payments sp
                      WHERE sp.invoice_id = ${i}.id AND sp.company_id = ${i}.company_id${upTo(
                        "sp.date",
                        opts
                      )}), 0)`,
    credited: `(COALESCE((SELECT SUM(-scn.total) FROM invoices scn
                           WHERE scn.original_invoice_id = ${i}.id
                             AND scn.company_id = ${i}.company_id
                             AND scn.invoice_type = 'credit_note'
                             AND scn.status NOT IN (${list(NON_RECEIVABLE_INVOICE_STATUSES)})${upTo(
                               "scn.date",
                               opts
                             )}), 0)
              + COALESCE((SELECT SUM(ABS(slc.total)) FROM credit_notes slc
                           WHERE slc.invoice_id = ${i}.id AND slc.status = 'issued'
                             AND slc.company_id = ${i}.company_id
                             AND slc.journal_entry_id IS NOT NULL
                             AND NOT EXISTS (SELECT 1 FROM invoices sm
                                              WHERE sm.legacy_credit_note_id = slc.id
                                                AND sm.company_id = slc.company_id)${upTo(
                                                  "slc.date",
                                                  opts
                                                )}), 0))`,
    applied: `COALESCE((SELECT SUM(sa.amount) FROM customer_credit_allocations sa
                         WHERE sa.invoice_id = ${i}.id AND sa.company_id = ${i}.company_id
                           AND sa.kind = 'apply'${upTo("sa.date", opts)}), 0)`,
  };
}

/** Total settled on invoice `i` (document currency). */
export function receivableSettledSql(i: string, opts: SettlementOptions = {}): string {
  const p = receivableSettlementPartsSql(i, opts);
  return `(${p.paid} + ${p.credited} + ${p.applied})`;
}

/** Open balance of invoice `i` in its own currency (0 for credit notes, never negative). */
export function receivableOpenSql(i: string, opts: SettlementOptions = {}): string {
  return `(CASE WHEN COALESCE(${i}.invoice_type, 'invoice') = 'credit_note' THEN 0
               ELSE GREATEST(${i}.total - ${receivableSettledSql(i, opts)}, 0) END)`;
}

/** Booking rate of a document alias (1 when missing). */
export const docRateSql = (alias: string) => `COALESCE(NULLIF(${alias}.exchange_rate, 0), 1)`;

/** Convert a document-currency expression to base fils at the document's booking rate. */
export const documentAmountBaseFilsSql = (amount: string, alias: string) =>
  `ROUND((${amount}) * ${docRateSql(alias)} * 100)::bigint`;

/** Open balance of invoice `i` in base-currency fils (bigint), rounded per document. */
export function receivableOpenBaseFilsSql(i: string, opts: SettlementOptions = {}): string {
  return documentAmountBaseFilsSql(receivableOpenSql(i, opts), i);
}

/**
 * Base-currency fils of credit that reduced A/R without settling an invoice: posted credit-note
 * invoices with no original, and posted legacy credit notes with no invoice that were never
 * consolidated. `companyParam` is the SQL placeholder for the company id.
 */
export function unappliedReceivableCreditsFilsSql(
  companyParam: string,
  opts: SettlementOptions = {}
): string {
  return `(COALESCE((SELECT SUM(ROUND(ABS(u.total) * ${docRateSql("u")} * 100))::bigint FROM invoices u
                      WHERE u.company_id = ${companyParam} AND u.invoice_type = 'credit_note'
                        AND u.original_invoice_id IS NULL
                        AND u.status NOT IN (${list(NON_RECEIVABLE_INVOICE_STATUSES)})
                        AND EXISTS (SELECT 1 FROM journal_entries uj
                                     WHERE uj.company_id = u.company_id AND uj.source = 'invoice'
                                       AND uj.source_id = u.id AND uj.status = 'posted')${upTo(
                                         "u.date",
                                         opts
                                       )}), 0)
          + COALESCE((SELECT SUM(ROUND(ABS(l.total) * 100))::bigint FROM credit_notes l
                       WHERE l.company_id = ${companyParam} AND l.invoice_id IS NULL
                         AND l.status = 'issued' AND l.journal_entry_id IS NOT NULL
                         AND NOT EXISTS (SELECT 1 FROM invoices lm
                                          WHERE lm.legacy_credit_note_id = l.id
                                            AND lm.company_id = l.company_id)${upTo(
                                              "l.date",
                                              opts
                                            )}), 0))`;
}

/** Total settled on bill `b` (document currency): Σ bill_payments.amount (reversals are negative). */
export function payableSettledSql(b: string, opts: SettlementOptions = {}): string {
  return `COALESCE((SELECT SUM(sbp.amount) FROM bill_payments sbp
                     WHERE sbp.bill_id = ${b}.id${upTo("sbp.payment_date", opts)}), 0)`;
}

/** Open balance of bill `b` in its own currency (never negative). */
export function payableOpenSql(b: string, opts: SettlementOptions = {}): string {
  return `GREATEST(COALESCE(${b}.total_amount, 0) - ${payableSettledSql(b, opts)}, 0)`;
}

/** Open balance of bill `b` in base-currency fils (bigint), rounded per document. */
export function payableOpenBaseFilsSql(b: string, opts: SettlementOptions = {}): string {
  return documentAmountBaseFilsSql(payableOpenSql(b, opts), b);
}

/** Unapplied remainder of debit note `vn` in its own currency (see unappliedDebitNotesFromSql). */
export const UNAPPLIED_DEBIT_NOTE_SQL =
  "GREATEST(COALESCE(vn.total_amount, 0) - COALESCE(apps.applied, 0), 0)";

/**
 * FROM ... WHERE of the non-void vendor debit notes of company `companyParam`, aliased `vn`, with
 * applications (`apps.applied`, document currency) joined. Shared by unappliedPayableCreditsFilsSql
 * and the FX exposure (which needs the per-note remainder).
 */
export function unappliedDebitNotesFromSql(
  companyParam: string,
  opts: SettlementOptions = {}
): string {
  // Aggregate once per company, using the bill indexes. Looking up payments by
  // source_document_id alone would scan bill_payments for every debit note.
  return `FROM vendor_debit_notes vn
                     LEFT JOIN (
                       SELECT va.source_document_id, SUM(va.amount) AS applied
                         FROM vendor_bills vb
                         JOIN bill_payments va ON va.bill_id = vb.id
                        WHERE vb.company_id = ${companyParam}
                          AND va.source_document_id IS NOT NULL
                          AND va.kind IN ('vendor_credit', 'reversal')${upTo("va.payment_date", opts)}
                        GROUP BY va.source_document_id
                     ) apps ON apps.source_document_id = vn.id
                    WHERE vn.company_id = ${companyParam} AND vn.status <> 'void'${upTo("vn.note_date", opts)}`;
}

/** Base-currency fils of unapplied vendor debit notes of company `companyParam`. */
export function unappliedPayableCreditsFilsSql(
  companyParam: string,
  opts: SettlementOptions = {}
): string {
  return `COALESCE((SELECT SUM(${documentAmountBaseFilsSql(UNAPPLIED_DEBIT_NOTE_SQL, "vn")})::bigint
                     ${unappliedDebitNotesFromSql(companyParam, opts)}), 0)`;
}

/**
 * T-1041: set-based form of the same settlement rule for readers that value MANY documents of one
 * company (aging). The correlated subqueries above run once per document row; these aggregate each
 * child table once per company (`GROUP BY` document id, `company_id` inside every aggregate) and
 * LEFT JOIN the single result row per document. Each child table is aggregated on its own, so the
 * joins never multiply rows. The figures are those of receivableOpenBaseFilsSql / payableOpenBaseFilsSql:
 * same filters, sums, `GREATEST(.., 0)`, per-document rounding. Receivables only: bill payments are one indexed
 * lookup per bill, and the same change measured no gain on payables. `asOf` is a SQL date expression
 * (required here; the cutoff uses the sargable forms of the Gulf-local date test). Callers that need
 * one document (or a handful) keep the per-row fragments, which use the document indexes directly.
 */
const dueBy = (col: string, asOf: string) => ` AND ${localDateOnOrBeforeSql(col, asOf)}`;

export interface SetBasedSettlement {
  /** LEFT JOINs to append after `FROM invoices i` / `FROM vendor_bills b` (aliases are fixed). */
  joins: string;
  /** Open balance in base-currency fils (bigint), identical to the per-row open*BaseFilsSql. */
  openBaseFils: string;
}

/** Set-based settlement of invoices aliased `i`; `companyParam` is the company id placeholder. */
export function receivableSettlementSetSql(
  i: string,
  companyParam: string,
  asOf: string
): SetBasedSettlement {
  const joins = `
         LEFT JOIN (SELECT sp.invoice_id, SUM(sp.amount) AS paid FROM invoice_payments sp
                     WHERE sp.company_id = ${companyParam}${dueBy("sp.date", asOf)}
                     GROUP BY sp.invoice_id) st_paid ON st_paid.invoice_id = ${i}.id
         LEFT JOIN (SELECT scn.original_invoice_id AS invoice_id, SUM(-scn.total) AS credited
                      FROM invoices scn
                     WHERE scn.company_id = ${companyParam} AND scn.original_invoice_id IS NOT NULL
                       AND scn.invoice_type = 'credit_note'
                       AND scn.status NOT IN (${list(NON_RECEIVABLE_INVOICE_STATUSES)})${dueBy("scn.date", asOf)}
                     GROUP BY scn.original_invoice_id) st_cn ON st_cn.invoice_id = ${i}.id
         LEFT JOIN (SELECT slc.invoice_id, SUM(ABS(slc.total)) AS credited FROM credit_notes slc
                     WHERE slc.company_id = ${companyParam} AND slc.invoice_id IS NOT NULL
                       AND slc.status = 'issued' AND slc.journal_entry_id IS NOT NULL
                       AND NOT EXISTS (SELECT 1 FROM invoices sm
                                        WHERE sm.legacy_credit_note_id = slc.id
                                          AND sm.company_id = slc.company_id)${dueBy("slc.date", asOf)}
                     GROUP BY slc.invoice_id) st_lc ON st_lc.invoice_id = ${i}.id
         LEFT JOIN (SELECT sa.invoice_id, SUM(sa.amount) AS applied FROM customer_credit_allocations sa
                     WHERE sa.company_id = ${companyParam} AND sa.invoice_id IS NOT NULL
                       AND sa.kind = 'apply'${dueBy("sa.date", asOf)}
                     GROUP BY sa.invoice_id) st_al ON st_al.invoice_id = ${i}.id`;
  const settled = `(COALESCE(st_paid.paid, 0) + (COALESCE(st_cn.credited, 0) + COALESCE(st_lc.credited, 0)) + COALESCE(st_al.applied, 0))`;
  const open = `(CASE WHEN COALESCE(${i}.invoice_type, 'invoice') = 'credit_note' THEN 0
               ELSE GREATEST(${i}.total - ${settled}, 0) END)`;
  return { joins, openBaseFils: documentAmountBaseFilsSql(open, i) };
}
