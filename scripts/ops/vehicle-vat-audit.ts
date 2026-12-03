#!/usr/bin/env -S npx tsx
// READ ONLY (T-352). Lists bills and receipts already posted with input VAT blocked by the old
// built-in motor-vehicle rule (before T-347): the account or category matched the old pattern
// ("Motor Vehicles", account 1250, "motor car", ...) but does NOT match the narrower
// personal-use rule. Their recoverable VAT was frozen at posting (bills.recoverable_vat_base,
// receipt_vat_treatments.recoverable_vat), so Box 9 is understated and the asset cost overstated.
//
// Nothing is written: every query runs inside a READ ONLY transaction that is rolled back. VAT
// figures are listed from the stored columns, never recomputed. The owner decides how to correct.
//
// Usage:
//   DATABASE_URL=... npx tsx scripts/ops/vehicle-vat-audit.ts [--company <id>] [--json-only]
//
// Output: one JSON document on stdout (a short human summary goes to stderr unless --json-only).

import {
  classifyVehicleBlock,
  type CompanyRuleKey,
  type ComponentText,
} from "./vehicle-vat-classify";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(2);
}

const args = process.argv.slice(2);
const flag = (name: string) => args.indexOf(name);
const companyFlag = flag("--company");
const companyArg = companyFlag >= 0 ? args[companyFlag + 1] : undefined;
if (companyFlag >= 0 && (!companyArg || companyArg.startsWith("--"))) {
  console.error("--company needs a company id");
  process.exit(2);
}
const jsonOnly = flag("--json-only") >= 0;

const VEHICLE_LABEL = "Motor vehicle for personal use: input VAT blocked (Art. 53)";
// Statuses the VAT engine reads for bills (server/tax/vat-engine.ts).
const NOT_POSTED_BILL = ["draft", "pending", "void", "cancelled", "rejected"];
// A return in one of these statuses has been declared; the document's period is closed for VAT.
const DECLARED_RETURN = ["submitted", "filed", "paid", "accepted", "amended"];

interface AuditRow {
  kind: "bill" | "receipt";
  companyId: string;
  documentId: string;
  number: string | null;
  counterparty: string | null;
  date: string | null;
  period: string | null;
  vatBlocked: string;
  currencyNote: string;
  accounts: Array<{ id: string | null; code: string | null; name: string | null }>;
  category: string | null;
  /** True when the document also has lines the NEW rule still blocks (genuine personal use). */
  alsoHasLegitimatelyBlockedLines: boolean;
  periodLocked: boolean;
  inFiledVatReturn: boolean;
  vatReturnIds: string[];
}

const { pool, closePool } = await import("../../server/db");

type Q = { query: (sql: string, params?: unknown[]) => Promise<{ rows: any[] }> };

const posting = (alias: string, dateExpr: string) => `
  EXISTS (SELECT 1 FROM month_end_close m
           WHERE m.company_id = ${alias}.company_id AND m.status = 'locked'
             AND ${dateExpr} <= m.period_end::date
             AND (m.lock_scope = 'through' OR ${dateExpr} >= date_trunc('month', m.period_end)::date)
         ) AS period_locked,
  COALESCE((SELECT array_agg(r.id::text) FROM vat_returns r
             WHERE r.company_id = ${alias}.company_id
               AND r.status = ANY($2::text[])
               AND ${dateExpr} BETWEEN r.period_start::date AND r.period_end::date), '{}') AS return_ids`;

async function companyRules(q: Q, companyId: string): Promise<CompanyRuleKey[]> {
  try {
    const { rows } = await q.query(
      `SELECT match_type, match_value FROM vat_recovery_rules WHERE company_id = $1`,
      [companyId]
    );
    return rows.map((r) => ({ matchType: r.match_type, matchValue: r.match_value }));
  } catch (err) {
    if ((err as { code?: string }).code === "42P01") return [];
    throw err;
  }
}

async function auditBills(q: Q, companyId: string, rules: CompanyRuleKey[]): Promise<AuditRow[]> {
  // "Below full": the stored rule-based recoverable amount is under the document VAT in base currency.
  const { rows: bills } = await q.query(
    `SELECT b.id, b.bill_number, b.vendor_name, b.bill_date, b.category, b.company_id, b.currency,
            to_char(b.bill_date::date, 'YYYY-MM-DD') AS d,
            ROUND(b.vat_amount * b.exchange_rate, 2)::text AS vat_base,
            b.recoverable_vat_base::text AS recoverable_base,
            (ROUND(b.vat_amount * b.exchange_rate, 2) - b.recoverable_vat_base)::text AS blocked,
            ${posting("b", "b.bill_date::date")}
       FROM vendor_bills b
      WHERE b.company_id = $1
        AND b.recoverable_vat_base IS NOT NULL
        AND b.recoverable_vat_base < ROUND(b.vat_amount * b.exchange_rate, 2)
        AND b.status <> ALL($3::text[])
      ORDER BY b.bill_date, b.id`,
    [companyId, DECLARED_RETURN, NOT_POSTED_BILL]
  );
  if (bills.length === 0) return [];
  const { rows: lines } = await q.query(
    `SELECT l.bill_id, l.account_id, a.code, a.name_en
       FROM bill_line_items l
       JOIN vendor_bills b ON b.id = l.bill_id AND b.company_id = $1
       LEFT JOIN accounts a ON a.id = l.account_id AND a.company_id = $1
      WHERE l.bill_id = ANY($2::uuid[])`,
    [companyId, bills.map((b) => b.id)]
  );
  const out: AuditRow[] = [];
  for (const b of bills) {
    const bLines = lines.filter((l) => l.bill_id === b.id);
    const comps = bLines.map((l): ComponentText & { id: string | null } => ({
      id: l.account_id,
      category: b.category,
      accountId: l.account_id,
      accountCode: l.code,
      accountName: l.name_en,
    }));
    const results = comps.map((c) => classifyVehicleBlock(c, rules));
    if (!results.some((r) => r.wronglyBlocked)) continue;
    const flagged = comps.filter((_, i) => results[i].wronglyBlocked);
    out.push({
      kind: "bill",
      companyId,
      documentId: b.id,
      number: b.bill_number,
      counterparty: b.vendor_name,
      date: b.d,
      period: b.d?.slice(0, 7) ?? null,
      vatBlocked: b.blocked,
      currencyNote: `base currency (document currency ${b.currency ?? "AED"}); document-level, not per line`,
      accounts: dedupeAccounts(flagged, bLines),
      category: b.category,
      alsoHasLegitimatelyBlockedLines: results.some((r) => r.newMatched),
      periodLocked: b.period_locked,
      inFiledVatReturn: b.return_ids.length > 0,
      vatReturnIds: b.return_ids,
    });
  }
  return out;
}

async function auditReceipts(
  q: Q,
  companyId: string,
  rules: CompanyRuleKey[]
): Promise<AuditRow[]> {
  const { rows } = await q.query(
    `SELECT r.id, r.invoice_number, r.merchant, r.category, r.company_id, r.currency,
            to_char(r.date::date, 'YYYY-MM-DD') AS d,
            t.non_recoverable_vat::text AS blocked, t.lines AS treatment_lines,
            ${posting("r", "r.date::date")}
       FROM receipt_vat_treatments t
       JOIN receipts r ON r.id = t.receipt_id AND r.company_id = t.company_id
      WHERE t.company_id = $1 AND r.company_id = $1
        AND t.rule_label = $3
        AND t.non_recoverable_vat > 0
      ORDER BY r.date, r.id`,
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
    const comps = lines.map((l: { accountId?: string }) => {
      const a = l.accountId ? byId.get(l.accountId) : undefined;
      return {
        category: r.category,
        accountId: l.accountId ?? null,
        accountCode: a?.code ?? null,
        accountName: a?.name_en ?? null,
      } as ComponentText;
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
      accounts: comps
        .filter((_: ComponentText, i: number) => results[i].wronglyBlocked)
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

function dedupeAccounts(
  flagged: Array<{ id: string | null }>,
  lines: Array<{ account_id: string | null; code: string | null; name_en: string | null }>
): AuditRow["accounts"] {
  const seen = new Set<string | null>();
  const out: AuditRow["accounts"] = [];
  for (const f of flagged) {
    if (seen.has(f.id)) continue;
    seen.add(f.id);
    const l = lines.find((x) => x.account_id === f.id);
    out.push({ id: f.id, code: l?.code ?? null, name: l?.name_en ?? null });
  }
  return out;
}

try {
  const client = await pool.connect();
  const report: {
    companies: Array<{ companyId: string; bills: AuditRow[]; receipts: AuditRow[] }>;
  } = { companies: [] };
  try {
    // Nothing below can write: the transaction is READ ONLY and always rolled back.
    await client.query("BEGIN READ ONLY");
    const ids: string[] = companyArg
      ? [companyArg]
      : (await client.query(`SELECT id FROM companies ORDER BY id`)).rows.map((r) => r.id);
    for (const companyId of ids) {
      const rules = await companyRules(client, companyId);
      const bills = await auditBills(client, companyId, rules);
      const receipts = await auditReceipts(client, companyId, rules);
      if (bills.length || receipts.length || companyArg) {
        report.companies.push({ companyId, bills, receipts });
      }
    }
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }

  console.log(JSON.stringify(report, null, 2));

  if (!jsonOnly) {
    const all = report.companies.flatMap((c) => [...c.bills, ...c.receipts]);
    const sum = all.reduce((n, r) => n + Math.round(Number(r.vatBlocked) * 100), 0) / 100;
    console.error(
      `vehicle VAT audit: ${all.length} document(s) in ${report.companies.length} compan${
        report.companies.length === 1 ? "y" : "ies"
      } (${all.filter((r) => r.kind === "bill").length} bills, ${
        all.filter((r) => r.kind === "receipt").length
      } receipts); input VAT blocked (document-level, base currency): ${sum.toFixed(2)}`
    );
    console.error(
      `  in a locked period: ${all.filter((r) => r.periodLocked).length}; in a declared VAT return: ${
        all.filter((r) => r.inFiledVatReturn).length
      }; also holding legitimately blocked lines: ${
        all.filter((r) => r.alsoHasLegitimatelyBlockedLines).length
      }. Nothing was written.`
    );
  }
} finally {
  await closePool();
}
