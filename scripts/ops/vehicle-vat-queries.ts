// Read-only queries for scripts/ops/vehicle-vat-audit.ts (T-352). No top-level side effects and no
// server imports, so tests/db can run them against the harness database.
import {
  classifyVehicleBlock,
  explainsBlock,
  type CompanyRuleKey,
  type ComponentText,
} from "./vehicle-vat-classify";

export type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

export const VEHICLE_LABEL = "Motor vehicle for personal use: input VAT blocked (Art. 53)";
// Statuses the VAT engine reads for bills (server/tax/vat-engine.ts).
export const NOT_POSTED_BILL = ["draft", "pending", "void", "cancelled", "rejected"];
// A return in one of these statuses has been declared; the document's period is closed for VAT.
export const DECLARED_RETURN = ["submitted", "filed", "paid", "accepted", "amended"];

export interface AuditRow {
  kind: "bill" | "receipt";
  companyId: string;
  documentId: string;
  number: string | null;
  counterparty: string | null;
  date: string | null;
  period: string | null;
  vatBlocked: string;
  currencyNote: string;
  /** True when the bill/receipt category text alone matched the old pattern. */
  matchedByCategory: boolean;
  /** Accounts whose own code or name matched (not the category). */
  accounts: Array<{ id: string | null; code: string | null; name: string | null }>;
  category: string | null;
  /** True when the document also has lines the NEW rule still blocks (genuine personal use). */
  alsoHasLegitimatelyBlockedLines: boolean;
  periodLocked: boolean;
  inFiledVatReturn: boolean;
  vatReturnIds: string[];
}

/** A document below full recovery whose lines could not be read from a posted journal. */
export interface UnclassifiableRow {
  kind: "bill";
  companyId: string;
  documentId: string;
  number: string | null;
  counterparty: string | null;
  date: string | null;
  vatBlocked: string;
  reason: string;
}

export interface CompanyAudit {
  companyId: string;
  baseCurrency: string;
  bills: AuditRow[];
  receipts: AuditRow[];
  unclassifiable: UnclassifiableRow[];
}

const posting = (alias: string, dateExpr: string) => `
  EXISTS (SELECT 1 FROM month_end_close m
           WHERE m.company_id = ${alias}.company_id AND m.status = 'locked'
             AND ${dateExpr} <= m.period_end::date
             AND (m.lock_scope = 'through' OR ${dateExpr} >= date_trunc('month', m.period_end)::date)
         ) AS period_locked,
  COALESCE((SELECT array_agg(vr.id::text) FROM vat_returns vr
             WHERE vr.company_id = ${alias}.company_id
               AND vr.status = ANY($2::text[])
               AND ${dateExpr} BETWEEN vr.period_start::date AND vr.period_end::date), '{}') AS return_ids`;

export async function companyRules(q: Q, companyId: string): Promise<CompanyRuleKey[]> {
  // Probe first: an error inside the READ ONLY transaction would abort it.
  const probe = await q.query(`SELECT to_regclass('vat_recovery_rules') AS t`);
  if (!probe.rows[0]?.t) return [];
  const { rows } = await q.query(
    `SELECT match_type, match_value FROM vat_recovery_rules WHERE company_id = $1`,
    [companyId]
  );
  return rows.map((r) => ({ matchType: r.match_type, matchValue: r.match_value }));
}

export async function baseCurrencyOfCompany(q: Q, companyId: string): Promise<string> {
  const { rows } = await q.query(
    `SELECT COALESCE(NULLIF(UPPER(TRIM(base_currency)), ''), 'AED') AS c FROM companies WHERE id = $1`,
    [companyId]
  );
  return rows[0]?.c ?? "AED";
}

export async function auditBills(
  q: Q,
  companyId: string,
  rules: CompanyRuleKey[]
): Promise<{ rows: AuditRow[]; unclassifiable: UnclassifiableRow[] }> {
  // Rate 1 unless the bill currency differs from the company base currency (as posting does).
  // "Below full": the stored rule-based recoverable amount is under the document VAT in base
  // currency. A bill-level percentage below 100 bypasses the rules at posting, so it is excluded.
  const { rows: bills } = await q.query(
    `WITH b0 AS (
       SELECT b.*, COALESCE(NULLIF(UPPER(TRIM(c.base_currency)), ''), 'AED') AS base_cur,
              CASE WHEN COALESCE(NULLIF(UPPER(TRIM(b.currency)), ''), COALESCE(NULLIF(UPPER(TRIM(c.base_currency)), ''), 'AED'))
                        <> COALESCE(NULLIF(UPPER(TRIM(c.base_currency)), ''), 'AED')
                   THEN b.exchange_rate ELSE 1 END AS rate
         FROM vendor_bills b JOIN companies c ON c.id = b.company_id
        WHERE b.company_id = $1)
     SELECT b.id, b.bill_number, b.vendor_name, b.bill_date, b.category, b.company_id, b.currency,
            to_char(b.bill_date::date, 'YYYY-MM-DD') AS d,
            ROUND(b.vat_amount * b.rate, 2)::text AS vat_base,
            b.recoverable_vat_base::text AS recoverable_base,
            (ROUND(b.vat_amount * b.rate, 2) - b.recoverable_vat_base)::text AS blocked,
            ${posting("b", "b.bill_date::date")}
       FROM b0 b
      WHERE b.recoverable_vat_base IS NOT NULL
        AND b.recoverable_vat_base < ROUND(b.vat_amount * b.rate, 2)
        AND b.recoverable_vat_percent >= 100
        AND b.status <> ALL($3::text[])
      ORDER BY b.bill_date, b.id`,
    [companyId, DECLARED_RETURN, NOT_POSTED_BILL]
  );
  if (bills.length === 0) return { rows: [], unclassifiable: [] };
  // Accounts that fed the recovery decision. planBillJournal decides recovery on each LINE's
  // resolved account (line account, category map, vendor default), but stocked product lines are
  // then re-debited to Inventory/GRNI/COGS. So classify on the UNION of (a) the non-VAT debit
  // accounts of the bill's current (unreversed) journal, (b) the non-null bill_line_items.account_id,
  // and (c) the vendor default expense account when a line has no account of its own. The category
  // map (CATEGORY_ACCOUNT_CODES) never targets a vehicle account, and the category text itself is
  // classified as its own component below.
  const billIds = bills.map((b) => b.id);
  const { rows: journalAccts } = await q.query(
    `SELECT DISTINCT je.source_id::text AS bill_id, a.id AS account_id, a.code, a.name_en
       FROM journal_entries je
       JOIN journal_lines jl ON jl.entry_id = je.id
       JOIN accounts a ON a.id = jl.account_id AND a.company_id = je.company_id
      WHERE je.company_id = $1 AND je.source = 'bill' AND je.source_id = ANY($2::uuid[])
        AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL AND je.entry_kind <> 'reversal'
        AND jl.debit > 0 AND COALESCE(a.is_vat_account, false) = false`,
    [companyId, billIds]
  );
  const { rows: lineAccts } = await q.query(
    `SELECT DISTINCT li.bill_id::text AS bill_id, a.id AS account_id, a.code, a.name_en
       FROM bill_line_items li
       JOIN vendor_bills vb ON vb.id = li.bill_id AND vb.company_id = $1
       JOIN accounts a ON a.id = li.account_id AND a.company_id = vb.company_id
      WHERE li.bill_id = ANY($2::uuid[])`,
    [companyId, billIds]
  );
  const { rows: defaultAccts } = await q.query(
    `SELECT DISTINCT vb.id::text AS bill_id, a.id AS account_id, a.code, a.name_en
       FROM vendor_bills vb
       JOIN vendors v ON v.id = vb.vendor_id AND v.company_id = vb.company_id
       JOIN accounts a ON a.id = v.default_expense_account_id AND a.company_id = vb.company_id
      WHERE vb.company_id = $1 AND vb.id = ANY($2::uuid[])
        AND EXISTS (SELECT 1 FROM bill_line_items li WHERE li.bill_id = vb.id AND li.account_id IS NULL)`,
    [companyId, billIds]
  );
  const accountsOf = (billId: string) => {
    const seen = new Map<string, { account_id: string; code: string; name_en: string }>();
    for (const l of [...journalAccts, ...lineAccts, ...defaultAccts])
      if (String(l.bill_id) === String(billId)) seen.set(String(l.account_id), l);
    return [...seen.values()];
  };
  const rowsOut: AuditRow[] = [];
  const unclassifiable: UnclassifiableRow[] = [];
  for (const b of bills) {
    const comps = accountsOf(b.id).map(
      (l): ComponentText => ({
        category: b.category,
        accountId: l.account_id,
        accountCode: l.code,
        accountName: l.name_en,
      })
    );
    // The category text on its own (no account): a "motor vehicle" category blocked every line.
    const categoryComp: ComponentText = { category: b.category, accountId: null };
    const catResult = classifyVehicleBlock(categoryComp, rules);
    const results = comps.map((c) => classifyVehicleBlock(c, rules));
    const byAccount = comps.map(
      (c, i) =>
        results[i].wronglyBlocked && classifyVehicleBlock({ ...c, category: null }, []).oldMatched
    );
    const matchedByCategory = catResult.wronglyBlocked;
    if (!matchedByCategory && !byAccount.some(Boolean)) {
      const explained = [categoryComp, ...comps].some((c) => explainsBlock(c, rules));
      if (!explained) {
        unclassifiable.push({
          kind: "bill",
          companyId,
          documentId: b.id,
          number: b.bill_number,
          counterparty: b.vendor_name,
          date: b.d,
          vatBlocked: b.blocked,
          reason:
            comps.length === 0
              ? "recovery below full but no journal debit, line or default account was found; check the bill by hand"
              : "recovery below full and no line account, journal account, category or company rule explains it; check the bill by hand",
        });
      }
      continue;
    }
    rowsOut.push({
      kind: "bill",
      companyId,
      documentId: b.id,
      number: b.bill_number,
      counterparty: b.vendor_name,
      date: b.d,
      period: b.d?.slice(0, 7) ?? null,
      vatBlocked: b.blocked,
      currencyNote: `base currency (document currency ${b.currency ?? "AED"}); document-level, not per line`,
      matchedByCategory,
      accounts: comps
        .filter((_, i) => byAccount[i])
        .map((c) => ({
          id: c.accountId ?? null,
          code: c.accountCode ?? null,
          name: c.accountName ?? null,
        })),
      category: b.category,
      alsoHasLegitimatelyBlockedLines: catResult.newMatched || results.some((r) => r.newMatched),
      periodLocked: b.period_locked,
      inFiledVatReturn: b.return_ids.length > 0,
      vatReturnIds: b.return_ids,
    });
  }
  return { rows: rowsOut, unclassifiable };
}

export async function auditReceipts(
  q: Q,
  companyId: string,
  rules: CompanyRuleKey[]
): Promise<AuditRow[]> {
  const dateExpr = "COALESCE(r.date, r.created_at)::date";
  // A split receipt's header rule_label is only its first labelled line, so filter per line.
  const { rows } = await q.query(
    `SELECT r.id, r.invoice_number, r.merchant, r.category, r.company_id, r.currency,
            to_char(${dateExpr}, 'YYYY-MM-DD') AS d,
            t.non_recoverable_vat::text AS blocked, t.lines AS treatment_lines,
            ${posting("r", dateExpr)}
       FROM receipt_vat_treatments t
       JOIN receipts r ON r.id = t.receipt_id AND r.company_id = t.company_id
      WHERE t.company_id = $1 AND r.company_id = $1
        AND r.posted = true
        AND EXISTS (SELECT 1 FROM jsonb_array_elements(t.lines) x WHERE x->>'rule' = $3)
        AND t.non_recoverable_vat > 0
      ORDER BY ${dateExpr}, r.id`,
    [companyId, DECLARED_RETURN, VEHICLE_LABEL]
  );
  if (rows.length === 0) return [];
  const accountIds = new Set<string>();
  for (const r of rows)
    for (const l of r.treatment_lines ?? []) if (l?.accountId) accountIds.add(l.accountId);
  const { rows: accts } = await q.query(
    `SELECT id, code, name_en FROM accounts WHERE company_id = $1 AND id = ANY($2::uuid[])`,
    [companyId, [...accountIds]]
  );
  const byId = new Map(accts.map((a) => [a.id, a]));
  const out: AuditRow[] = [];
  for (const r of rows) {
    // Only treatment lines that carry the vehicle label were blocked by the vehicle rule.
    const lines = (r.treatment_lines ?? []).filter(
      (l: { rule?: string | null }) => l?.rule === VEHICLE_LABEL
    );
    const comps = lines.map((l: { accountId?: string }): ComponentText => {
      const a = l.accountId ? byId.get(l.accountId) : undefined;
      return {
        category: r.category,
        accountId: l.accountId ?? null,
        accountCode: a?.code ?? null,
        accountName: a?.name_en ?? null,
      };
    });
    const results = comps.map((c: ComponentText) => classifyVehicleBlock(c, rules));
    if (!results.some((x: { wronglyBlocked: boolean }) => x.wronglyBlocked)) continue;
    out.push({
      kind: "receipt",
      companyId,
      documentId: r.id,
      number: r.invoice_number,
      counterparty: r.merchant,
      date: r.d,
      period: r.d?.slice(0, 7) ?? null,
      vatBlocked: r.blocked,
      currencyNote: `base currency (receipt currency ${r.currency ?? "AED"}); document-level, not per line`,
      matchedByCategory: classifyVehicleBlock({ category: r.category, accountId: null }, rules)
        .wronglyBlocked,
      accounts: comps
        .filter(
          (c: ComponentText, i: number) =>
            results[i].wronglyBlocked &&
            classifyVehicleBlock({ ...c, category: null }, []).oldMatched
        )
        .map((c: ComponentText) => ({
          id: c.accountId ?? null,
          code: c.accountCode ?? null,
          name: c.accountName ?? null,
        })),
      category: r.category,
      alsoHasLegitimatelyBlockedLines: results.some((x: { newMatched: boolean }) => x.newMatched),
      periodLocked: r.period_locked,
      inFiledVatReturn: r.return_ids.length > 0,
      vatReturnIds: r.return_ids,
    });
  }
  return out;
}

export async function auditCompany(q: Q, companyId: string): Promise<CompanyAudit> {
  const rules = await companyRules(q, companyId);
  const baseCurrency = await baseCurrencyOfCompany(q, companyId);
  const b = await auditBills(q, companyId, rules);
  const receipts = await auditReceipts(q, companyId, rules);
  return { companyId, baseCurrency, bills: b.rows, receipts, unclassifiable: b.unclassifiable };
}
