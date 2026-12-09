#!/usr/bin/env -S npx tsx
// READ ONLY (SELECT only; nothing is written). T-2015: before the recurring scheduler converts
// templates into the company base currency, lists companies whose base currency is not AED but
// which still have ACTIVE recurring invoice templates stored as AED (the old default). For each:
// company id, base currency, active AED template count, and whether a rate AED -> base resolves
// through fx.getRate for that company (the rate the scheduler would use).
//
// Usage:
//   DATABASE_URL=... npx tsx scripts/ops/report-aed-templates-nonaed-base.ts
//
// Output: tab separated rows. Exit code 1 when any row is listed or any lacks a rate.

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(2);
}

const { sql } = await import("drizzle-orm");
const { closePool, db } = await import("../../server/db");
const { getRate } = await import("../../server/services/fx");
const { DomainError } = await import("../../server/errors");

try {
  const result = await db.execute(sql`
    SELECT c.id AS company_id, c.base_currency, COUNT(*)::int AS template_count
      FROM recurring_invoices ri
      JOIN companies c ON c.id = ri.company_id
     WHERE ri.is_active = true AND ri.currency = 'AED' AND c.base_currency <> 'AED'
     GROUP BY c.id, c.base_currency
     ORDER BY c.id`);
  const rows =
    (result as unknown as { rows?: Array<Record<string, unknown>> }).rows ??
    (result as unknown as Array<Record<string, unknown>>);
  let missing = 0;
  console.log(["company_id", "base_currency", "aed_templates", "aed_to_base_rate"].join("\t"));
  for (const r of rows) {
    const companyId = String(r.company_id);
    const base = String(r.base_currency);
    let hasRate: boolean;
    try {
      await getRate(companyId, "AED", base);
      hasRate = true;
    } catch (err) {
      if (err instanceof DomainError && err.code === "NO_EXCHANGE_RATE") hasRate = false;
      else throw err;
    }
    if (!hasRate) missing++;
    console.log([companyId, base, r.template_count, hasRate ? "yes" : "NO"].join("\t"));
  }
  console.log(`${rows.length} company(ies) listed, ${missing} without an AED -> base rate`);
  process.exitCode = rows.length > 0 ? 1 : 0;
} finally {
  await closePool();
}
