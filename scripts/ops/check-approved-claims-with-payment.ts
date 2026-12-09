#!/usr/bin/env -S npx tsx
// READ ONLY. Lists expense claims whose status is still `approved` although a live (posted, not
// reversed, not a reversal entry) `expense_claim_payment` journal entry exists for them: the
// claim is settled in the ledger but looks owed. Nothing is written; staff decide per claim.
//
// Usage:
//   DATABASE_URL=... npx tsx scripts/ops/check-approved-claims-with-payment.ts
//
// Output: company, claim, payment entry, entry number, date, title. Exit code 1 when any row is
// listed.

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(2);
}

const { sql } = await import("drizzle-orm");
const { closePool, db } = await import("../../server/db");

try {
  const result = await db.execute(sql`
    SELECT ec.company_id, ec.id AS claim_id, ec.title, je.id AS entry_id, je.entry_number, je.date
      FROM expense_claims ec
      JOIN journal_entries je
        ON je.company_id = ec.company_id AND je.source = 'expense_claim_payment'
       AND je.source_id = ec.id
     WHERE ec.status = 'approved' AND je.status = 'posted'
       AND je.reversed_by_entry_id IS NULL AND je.entry_kind <> 'reversal'
     ORDER BY ec.company_id, ec.id`);
  const rows = (result as unknown as { rows?: Array<Record<string, unknown>> }).rows ?? [];
  for (const r of rows) {
    console.log(
      [r.company_id, r.claim_id, r.entry_id, r.entry_number, String(r.date), r.title].join("\t")
    );
  }
  console.log(`${rows.length} approved claim(s) with a live payment entry`);
  process.exitCode = rows.length > 0 ? 1 : 0;
} finally {
  await closePool();
}
