#!/usr/bin/env -S npx tsx
// READ ONLY (SELECT only; nothing is written). T-2015: before the recurring scheduler converts
// templates into the company base currency, lists companies whose base currency is not AED but
// which still have recurring invoice templates (active or paused) stored as AED (the old default). For each:
// company id, base currency, active and inactive AED template counts, and whether a rate
// AED -> base resolves through getRate for that company (the rate the scheduler would use), with
// its date and stale flag. A row whose rate lookup throws prints "ERROR <code>" and the report
// carries on. Companies with ANY AED template are listed, including ones with only paused
// templates (a paused template re-enabled later would still convert).
//
// Usage:
//   DATABASE_URL=... npx tsx scripts/ops/report-aed-templates-nonaed-base.ts
//
// Exit code 1 when any row is listed.

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(2);
}

const { sql } = await import("drizzle-orm");
const { closePool, db } = await import("../../server/db");
const { getRate } = await import("../../server/services/fx/rates");

try {
  // Blank base currency means AED (baseCurrencyOf), so it is compared trimmed and upper-cased.
  const result = await db.execute(sql`
    SELECT c.id AS company_id,
           upper(btrim(c.base_currency)) AS base_currency,
           COUNT(*) FILTER (WHERE ri.is_active)::int AS active_count,
           COUNT(*) FILTER (WHERE NOT ri.is_active)::int AS inactive_count
      FROM recurring_invoices ri
      JOIN companies c ON c.id = ri.company_id
     WHERE ri.currency = 'AED'
       AND btrim(coalesce(c.base_currency, '')) <> ''
       AND upper(btrim(c.base_currency)) <> 'AED'
     GROUP BY c.id, upper(btrim(c.base_currency))
     ORDER BY c.id`);
  const rows =
    (result as unknown as { rows?: Array<Record<string, unknown>> }).rows ??
    (result as unknown as Array<Record<string, unknown>>);
  let missing = 0;
  console.log(
    [
      "company_id",
      "base_currency",
      "active_aed_templates",
      "inactive_aed_templates",
      "aed_to_base_rate",
      "rate_date",
      "stale",
    ].join("\t")
  );
  for (const r of rows) {
    const companyId = String(r.company_id);
    const base = String(r.base_currency);
    let cells: [string, string, string];
    try {
      const rate = await getRate(companyId, "AED", base);
      cells = ["yes", rate.date, String(rate.stale)];
    } catch (err) {
      missing++;
      const code = (err as { code?: string } | null)?.code;
      cells = code === "NO_EXCHANGE_RATE" ? ["NO", "", ""] : [`ERROR ${code ?? "UNKNOWN"}`, "", ""];
    }
    console.log([companyId, base, r.active_count, r.inactive_count, ...cells].join("\t"));
  }
  console.log(`${rows.length} company(ies) listed, ${missing} without a usable AED -> base rate`);
  process.exitCode = rows.length > 0 ? 1 : 0;
} finally {
  await closePool();
}
