// Read-only queries and classification for scripts/ops/receipt-autopilot-vat-audit.ts (T-597).
// No top-level server imports (tests/db import this after the harness sets DATABASE_URL); the
// server modules are loaded inside the functions that need them.
//
// Nothing here writes. The candidate query runs in a READ ONLY transaction that is rolled back, and
// each receipt is re-planned with planReceiptJournal inside a READ ONLY transaction that is ALWAYS
// rolled back (the planner only reads accounts, rates, rules and the company's VAT registration).

/** A posted receipt with no receipt_vat_treatments row whose live journal entry was an autopilot post. */
import { toFils } from "../../shared/money";

export interface AutopilotReceiptCandidate {
  companyId: string;
  receiptId: string;
  entryId: string;
  date: string | null;
  merchant: string | null;
  currency: string | null;
  /** Input-VAT debit minus credit on the autopilot entry, in fils (what the ledger booked as recoverable). */
  ledgerBookedFils: number;
  /**
   * What the VAT 201 counts as recoverable for this receipt: with no treatment row the engine
   * (collectReceipts) takes the whole receipt VAT, each component converted at the book rate.
   * Filled in by auditReceiptAutopilotVat (needs the engine helpers); 0 until then.
   */
  vat201RecoverableFils: number;
  /** journal_entries.source of the posting; anything but 'receipt' is a pre-kernel legacy entry. */
  entrySource: string;
  /** Raw receipt fields the VAT 201 figure is computed from. */
  raw: {
    vatAmount: unknown;
    currency: string | null;
    exchangeRate: unknown;
    lines: unknown;
    baseCurrency: string;
    supplierTrn?: string | null;
    reverseCharge?: boolean | null;
  };
  periodLocked: boolean;
  /** Declared VAT returns (submitted/filed/paid/accepted/amended) whose period contains the receipt date. */
  vatReturnIds: string[];
}

export interface PlannedVat {
  /** Input VAT recoverable under today's rules (base currency fils). */
  recoverableFils: number;
  ruleLabel: string | null;
}

export type Planner = (
  c: AutopilotReceiptCandidate
) => Promise<{ planned: PlannedVat } | { error: string }>;

export interface AutopilotVatAuditRow {
  companyId: string;
  receiptId: string;
  date: string | null;
  merchant: string | null;
  ledgerBookedFils: number;
  vat201RecoverableFils: number;
  recoverableTodayFils: number | null;
  /** VAT 201 recoverable - today (positive = Box 9 overstated). Null when it could not be planned. */
  differenceFils: number | null;
  /** Ledger input VAT - today. Null when it could not be planned. */
  ledgerDifferenceFils: number | null;
  entrySource: string;
  ruleLabel: string | null;
  periodLocked: boolean;
  inFiledVatReturn: boolean;
  vatReturnIds: string[];
  plannerError: string | null;
  suggestedAction: string;
}

export interface AutopilotVatAudit {
  rows: AutopilotVatAuditRow[];
  /** Candidates where both the ledger and the VAT 201 equal today's rules (not listed in rows). */
  unchanged: number;
  /** Candidates the VAT 201 does not count as plain input VAT (see skipReasonOn201); not audited. */
  skipped: { intraGroup: number; notReportable: number; beforeRegistration: number };
  /** Sum of the VAT 201 overstatement over the listed rows, per company (base currency fils). */
  vat201OverstatementFilsByCompany: Record<string, number>;
}

// A return in one of these statuses has been declared; the document's period is closed for VAT.
export const DECLARED_RETURN = ["submitted", "filed", "paid", "accepted", "amended"];

type Queryable = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export function suggestAction(row: {
  differenceFils: number | null;
  ledgerDifferenceFils: number | null;
  entrySource: string;
  periodLocked: boolean;
  inFiledVatReturn: boolean;
  plannerError: string | null;
}): string {
  if (row.plannerError !== null) return "check by hand: today's rules could not be applied";
  if (row.differenceFils === 0 && row.ledgerDifferenceFils === 0) {
    return "none: matches today's rules";
  }
  if (row.inFiledVatReturn) {
    return "adviser decision: the VAT return is declared; correct as a current-period adjustment";
  }
  if (row.periodLocked) {
    return "adviser decision: the period is locked; unlock it or adjust in the current period";
  }
  if (row.entrySource !== "receipt") {
    return "adviser decision: legacy system entry, reverse manually and repost; /revise cannot find it";
  }
  return "revise via POST /api/receipts/:id/revise (period is open)";
}

/** Pure per-receipt classification from a candidate and the planner outcome. */
export function classifyCandidate(
  c: AutopilotReceiptCandidate,
  outcome: { planned: PlannedVat } | { error: string }
): AutopilotVatAuditRow {
  const planned = "planned" in outcome ? outcome.planned : null;
  const differenceFils = planned ? c.vat201RecoverableFils - planned.recoverableFils : null;
  const ledgerDifferenceFils = planned ? c.ledgerBookedFils - planned.recoverableFils : null;
  const base = {
    differenceFils,
    ledgerDifferenceFils,
    entrySource: c.entrySource,
    periodLocked: c.periodLocked,
    inFiledVatReturn: c.vatReturnIds.length > 0,
    plannerError: "error" in outcome ? outcome.error : null,
  };
  return {
    companyId: c.companyId,
    receiptId: c.receiptId,
    date: c.date,
    merchant: c.merchant,
    ledgerBookedFils: c.ledgerBookedFils,
    vat201RecoverableFils: c.vat201RecoverableFils,
    recoverableTodayFils: planned ? planned.recoverableFils : null,
    differenceFils,
    ledgerDifferenceFils,
    entrySource: c.entrySource,
    ruleLabel: planned ? planned.ruleLabel : null,
    periodLocked: base.periodLocked,
    inFiledVatReturn: base.inFiledVatReturn,
    vatReturnIds: c.vatReturnIds,
    plannerError: base.plannerError,
    suggestedAction: suggestAction(base),
  };
}

/** The candidate query. Read only; filter by company when given. */
export async function findCandidates(
  q: Queryable,
  companyId?: string
): Promise<AutopilotReceiptCandidate[]> {
  const hasTreatments = (await q.query(`SELECT to_regclass('receipt_vat_treatments') AS t`)).rows[0]
    ?.t;
  const { rows } = await q.query(
    `SELECT r.id, r.company_id, r.merchant, r.currency, je.id AS entry_id, je.source AS entry_source,
            r.vat_amount, r.exchange_rate, r.lines, r.supplier_trn, r.reverse_charge,
            COALESCE(NULLIF(UPPER(TRIM(co.base_currency)), ''), 'AED') AS base_cur,
            to_char(COALESCE(r.date, r.created_at)::date, 'YYYY-MM-DD') AS d,
            COALESCE((SELECT SUM(jl.debit - jl.credit)
                        FROM journal_lines jl
                        JOIN accounts a ON a.id = jl.account_id AND a.company_id = je.company_id
                       WHERE jl.entry_id = je.id AND a.is_vat_account = true AND a.vat_type = 'input'),
                     0)::text AS booked,
            EXISTS (SELECT 1 FROM month_end_close m
                     WHERE m.company_id = r.company_id AND m.status = 'locked'
                       AND COALESCE(r.date, r.created_at)::date <= m.period_end::date
                       AND (COALESCE(m.lock_scope, 'month') = 'through'
                            OR COALESCE(r.date, r.created_at)::date
                               >= date_trunc('month', m.period_end)::date)
                   ) AS period_locked,
            COALESCE((SELECT array_agg(vr.id::text) FROM vat_returns vr
                       WHERE vr.company_id = r.company_id AND vr.status = ANY($2::text[])
                         AND COALESCE(r.date, r.created_at)::date
                             BETWEEN vr.period_start::date AND vr.period_end::date), '{}') AS return_ids
       FROM receipts r
       JOIN companies co ON co.id = r.company_id
       JOIN journal_entries je
         ON je.id = r.journal_entry_id AND je.company_id = r.company_id
        AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL
        AND je.entry_kind <> 'reversal'
      WHERE r.posted = true
        AND (r.auto_posted = true OR je.memo_key = 'receiptAutopilot'
             OR je.memo LIKE 'Receipt Autopilot:%')
        ${companyId ? "AND r.company_id = $1" : "AND $1::text IS NULL"}
        ${hasTreatments ? "AND NOT EXISTS (SELECT 1 FROM receipt_vat_treatments t WHERE t.receipt_id = r.id)" : ""}
      ORDER BY r.company_id, COALESCE(r.date, r.created_at), r.id`,
    [companyId ?? null, DECLARED_RETURN]
  );
  return rows.map((r) => ({
    companyId: r.company_id,
    receiptId: r.id,
    entryId: r.entry_id,
    date: r.d,
    merchant: r.merchant,
    currency: r.currency,
    ledgerBookedFils: toFils(String(r.booked), { rounding: "halfUp" }),
    vat201RecoverableFils: 0,
    entrySource: r.entry_source,
    raw: {
      vatAmount: r.vat_amount,
      currency: r.currency,
      exchangeRate: r.exchange_rate,
      lines: r.lines,
      baseCurrency: r.base_cur,
      supplierTrn: r.supplier_trn ?? null,
      reverseCharge: r.reverse_charge ?? null,
    },
    periodLocked: !!r.period_locked,
    vatReturnIds: (r.return_ids as string[]) ?? [],
  }));
}

class Rollback extends Error {
  constructor(readonly outcome: { planned: PlannedVat } | { error: string }) {
    super("rollback");
  }
}

/** Plans a receipt with today's rules inside a READ ONLY transaction that is always rolled back. */
export function createServerPlanner(): Planner {
  return async (c) => {
    const [{ db }, { sql, and, eq }, { receipts }, { planReceiptJournal }] = await Promise.all([
      import("../../server/db"),
      import("drizzle-orm"),
      import("../../shared/schema"),
      import("../../server/services/receipt-posting.service"),
    ]);
    try {
      await db.transaction(async (tx) => {
        await tx.execute(sql`SET TRANSACTION READ ONLY`);
        const [receipt] = await tx
          .select()
          .from(receipts)
          .where(and(eq(receipts.id, c.receiptId), eq(receipts.companyId, c.companyId)));
        if (!receipt) throw new Rollback({ error: "receipt not found" });
        if (!receipt.paymentAccountId) {
          throw new Rollback({ error: "receipt has no payment account" });
        }
        try {
          const plan = await planReceiptJournal(
            receipt,
            { expenseAccountId: receipt.accountId, paymentAccountId: receipt.paymentAccountId },
            tx as unknown as typeof db
          );
          throw new Rollback({
            planned: {
              recoverableFils: plan.vatTreatment.recoverableVatFils,
              ruleLabel: plan.vatTreatment.ruleLabel,
            },
          });
        } catch (err) {
          if (err instanceof Rollback) throw err;
          throw new Rollback({ error: err instanceof Error ? err.message : String(err) });
        }
      });
    } catch (err) {
      if (err instanceof Rollback) return err.outcome;
      return { error: err instanceof Error ? err.message : String(err) };
    }
    return { error: "planner did not run" };
  };
}

/**
 * The receipt VAT the VAT 201 counts as recoverable when no treatment row exists, computed as
 * server/tax/vat-engine.ts collectReceipts does: each component converted at the book rate.
 */
export async function vat201RecoverableOf(c: AutopilotReceiptCandidate): Promise<number> {
  const [{ fils, rateText }, { toBaseFils }] = await Promise.all([
    import("../../server/tax/vat-engine"),
    import("../../server/tax/vat-boxes"),
  ]);
  const bookRate = rateText(c.raw.currency, c.raw.exchangeRate, c.raw.baseCurrency) ?? "1";
  const split: Array<{ vatAmount?: unknown }> =
    Array.isArray(c.raw.lines) && c.raw.lines.length > 0
      ? c.raw.lines
      : [{ vatAmount: c.raw.vatAmount }];
  let vat = 0;
  for (const l of split) vat += toBaseFils(fils(l.vatAmount ?? 0), bookRate);
  return vat;
}

/**
 * Why the VAT 201 does not count this receipt's input VAT at all, or null when it does. Same rules
 * as server/tax/vat-engine.ts collectReceipts: a counterparty TRN eliminated by the VAT group
 * (isEliminatedTrn); a receipt purchaseKindFor calls not_reportable (no VAT); and, outside a group,
 * a receipt dated before the VAT registration date (T-555). Reverse-charge receipts are kept: the
 * engine still recovers their VAT (Box 10), the same recoverable figure compared here.
 */
export async function skipReasonOn201(
  c: AutopilotReceiptCandidate,
  scope: { eliminateTrns: ReadonlySet<string>; registrationDate?: string | null }
): Promise<"intraGroup" | "notReportable" | "beforeRegistration" | null> {
  const [{ isEliminatedTrn }, { purchaseKindFor }] = await Promise.all([
    import("../../server/tax/vat-engine"),
    import("../../server/tax/vat-boxes"),
  ]);
  if (isEliminatedTrn(c.raw.supplierTrn, scope.eliminateTrns)) return "intraGroup";
  if (scope.registrationDate && c.date && c.date < scope.registrationDate) {
    return "beforeRegistration";
  }
  const kind = purchaseKindFor({
    supplyType: "standard_rated",
    vatFils: await vat201RecoverableOf(c),
    reverseCharge: c.raw.reverseCharge,
  });
  return kind === "not_reportable" ? "notReportable" : null;
}

/**
 * The audit. Phase 1 reads the candidates in a READ ONLY transaction; phase 2 plans each receipt in
 * its own READ ONLY transaction that is rolled back. Nothing is written.
 */
export async function auditReceiptAutopilotVat(
  opts: { companyId?: string; planner?: Planner } = {}
): Promise<AutopilotVatAudit> {
  const { pool } = await import("../../server/db");
  const client = await pool.connect();
  let candidates: AutopilotReceiptCandidate[];
  try {
    await client.query("BEGIN READ ONLY");
    candidates = await findCandidates(client, opts.companyId);
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }
  const planner = opts.planner ?? createServerPlanner();
  const rows: AutopilotVatAuditRow[] = [];
  const byCompany: Record<string, number> = {};
  let unchanged = 0;
  const skipped = { intraGroup: 0, notReportable: 0, beforeRegistration: 0 };
  const { loadVatAuditScope } = await import("../../server/tax/vat-engine");
  const scopes = new Map<string, Awaited<ReturnType<typeof loadVatAuditScope>>>();
  for (const c of candidates) {
    let scope = scopes.get(c.companyId);
    if (!scope) {
      scope = await loadVatAuditScope(c.companyId);
      scopes.set(c.companyId, scope);
    }
    const skip = await skipReasonOn201(c, scope);
    if (skip) {
      skipped[skip] += 1;
      continue;
    }
    c.vat201RecoverableFils = await vat201RecoverableOf(c);
    const row = classifyCandidate(c, await planner(c));
    if (row.differenceFils === 0 && row.ledgerDifferenceFils === 0) {
      unchanged += 1;
    } else {
      rows.push(row);
      byCompany[c.companyId] = (byCompany[c.companyId] ?? 0) + (row.differenceFils ?? 0);
    }
  }
  return { rows, unchanged, skipped, vat201OverstatementFilsByCompany: byCompany };
}
