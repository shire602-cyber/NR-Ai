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

import { auditCompany, type CompanyAudit } from "./vehicle-vat-queries";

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

const { pool, closePool } = await import("../../server/db");

try {
  const client = await pool.connect();
  const report: { companies: CompanyAudit[] } = { companies: [] };
  try {
    // Nothing below can write: the transaction is READ ONLY and always rolled back.
    await client.query("BEGIN READ ONLY");
    const ids: string[] = companyArg
      ? [companyArg]
      : (await client.query(`SELECT id FROM companies ORDER BY id`)).rows.map((r) => r.id);
    for (const companyId of ids) {
      const c = await auditCompany(client, companyId);
      if (c.bills.length || c.receipts.length || c.unclassifiable.length || companyArg) {
        report.companies.push(c);
      }
    }
  } finally {
    await client.query("ROLLBACK").catch(() => undefined);
    client.release();
  }

  console.log(JSON.stringify(report, null, 2));

  if (!jsonOnly) {
    // Totals are per company: companies can have different base currencies, so never mixed.
    for (const c of report.companies) {
      const all = [...c.bills, ...c.receipts];
      const sum = all.reduce((n, r) => n + Math.round(Number(r.vatBlocked) * 100), 0) / 100;
      console.error(
        `company ${c.companyId}: ${c.bills.length} bills, ${c.receipts.length} receipts; input VAT blocked (document-level): ${sum.toFixed(2)} ${c.baseCurrency}; in a locked period: ${all.filter((r) => r.periodLocked).length}; in a declared VAT return: ${all.filter((r) => r.inFiledVatReturn).length}; also holding legitimately blocked lines: ${all.filter((r) => r.alsoHasLegitimatelyBlockedLines).length}; UNCLASSIFIABLE bills (check by hand): ${c.unclassifiable.length}`
      );
    }
    console.error("Nothing was written.");
  }
} finally {
  await closePool();
}
