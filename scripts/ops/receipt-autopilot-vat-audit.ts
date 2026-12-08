#!/usr/bin/env -S npx tsx
// READ ONLY (T-597). Lists receipts the receipt autopilot posted BEFORE T-573 (commit a0da6fdc1):
// they have no receipt_vat_treatments row, so the VAT 201 (server/tax/vat-engine.ts collectReceipts)
// counts their whole VAT as recoverable standard-rated, including blocked categories (entertainment,
// company rules) and companies that are not VAT registered. Old autopilot debited all VAT to Input
// VAT whenever that account existed.
//
// For each such receipt (posted, live journal entry with memo_key 'receiptAutopilot', no treatment
// row) it re-plans the posting with today's planner (planReceiptJournal) inside a READ ONLY
// transaction that is always rolled back, and prints the VAT booked as recoverable, the VAT
// recoverable today, the difference, the rule label, whether the period is locked or the VAT
// return declared, and a suggested action. Receipts that already match today's rules are only
// counted.
//
// NOTHING IS WRITTEN and there is no --apply mode: whether to repost (revise) any receipt is an
// owner/adviser decision.
//
// Usage:
//   DATABASE_URL=... npx tsx scripts/ops/receipt-autopilot-vat-audit.ts [--company <id>] [--json]

import {
  auditReceiptAutopilotVat,
  type AutopilotVatAuditRow,
} from "./receipt-autopilot-vat-queries";

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(2);
}

const args = process.argv.slice(2);
const companyFlag = args.indexOf("--company");
const companyArg = companyFlag >= 0 ? args[companyFlag + 1] : undefined;
if (companyFlag >= 0 && (!companyArg || companyArg.startsWith("--"))) {
  console.error("--company needs a company id");
  process.exit(2);
}
const asJson = args.includes("--json");

const fmt = (fils: number | null) => (fils === null ? "n/a" : (fils / 100).toFixed(2));

function printTable(rows: AutopilotVatAuditRow[]) {
  const header = [
    "company",
    "receipt",
    "date",
    "merchant",
    "ledger",
    "vat201",
    "today",
    "vat201 diff",
    "rule",
    "locked",
    "filed",
    "action",
  ];
  const body = rows.map((r) => [
    r.companyId,
    r.receiptId,
    r.date ?? "",
    r.merchant ?? "",
    fmt(r.ledgerBookedFils),
    fmt(r.vat201RecoverableFils),
    fmt(r.recoverableTodayFils),
    fmt(r.differenceFils),
    r.ruleLabel ?? (r.plannerError ? `error: ${r.plannerError}` : ""),
    r.periodLocked ? "yes" : "no",
    r.inFiledVatReturn ? "yes" : "no",
    r.suggestedAction,
  ]);
  const widths = header.map((h, i) => Math.max(h.length, ...body.map((b) => b[i].length)));
  const line = (cells: string[]) => cells.map((c, i) => c.padEnd(widths[i])).join("  ");
  console.log(line(header));
  for (const b of body) console.log(line(b));
}

try {
  const audit = await auditReceiptAutopilotVat({ companyId: companyArg });
  if (asJson) {
    console.log(JSON.stringify(audit, null, 2));
  } else {
    if (audit.rows.length > 0) printTable(audit.rows);
    // Totals per company: companies can have different base currencies, never mixed.
    const counts = new Map<string, number>();
    for (const r of audit.rows) counts.set(r.companyId, (counts.get(r.companyId) ?? 0) + 1);
    for (const [id, n] of counts) {
      console.error(
        `company ${id}: ${n} receipts, VAT 201 recoverable VAT overstated by ${fmt(audit.vat201OverstatementFilsByCompany[id] ?? 0)}`
      );
    }
    console.error(
      `${audit.rows.length} receipts differ from today's rules; ${audit.unchanged} already match; ` +
        `skipped as the VAT 201 does not count them: ${audit.skipped.intraGroup} intra-group (TRN eliminated), ` +
        `${audit.skipped.notReportable} not reportable, ${audit.skipped.beforeRegistration} before the VAT registration date. ` +
        `Nothing was written.`
    );
    console.error(
      "Limitation: VAT group scope is read as it is today; a filed return uses the group frozen when it was filed."
    );
  }
} finally {
  const { closePool } = await import("../../server/db");
  await closePool();
}
