#!/usr/bin/env -S npx tsx
// READ ONLY. Lists email-intake sender addresses that are mapped (client_email_sources) to more than
// one live client of the NR firm (NR firm only; other firms are not covered). Intake refuses to route a
// sender with more than one ACTIVE mapping (T-119); a sender with one active and one paused
// mapping still routes today (only active mappings route). Staff should remove the extra mappings
// before go-live. Nothing is written.
//
// Usage:
//   DATABASE_URL=... npx tsx scripts/ops/list-conflicting-email-senders.ts
//
// Senders are compared trimmed and case-insensitively. Paused mappings are listed too (marked),
// because reactivating one would recreate the conflict. Output: firm, sender, companies.

if (!process.env.DATABASE_URL) {
  console.error("DATABASE_URL is required");
  process.exit(2);
}

const { asc, eq } = await import("drizzle-orm");
const { closePool, db } = await import("../../server/db");
const { clientEmailSources, companies } = await import("../../shared/schema");
const { firmClientCondition, NR_FIRM_ID } = await import("../../server/services/firm/scope");

try {
  const rows = await db
    .select({
      sender: clientEmailSources.senderEmail,
      sourceId: clientEmailSources.id,
      status: clientEmailSources.status,
      companyId: companies.id,
      companyName: companies.name,
    })
    .from(clientEmailSources)
    .innerJoin(companies, eq(companies.id, clientEmailSources.companyId))
    .where(firmClientCondition(NR_FIRM_ID, true))
    .orderBy(asc(clientEmailSources.senderEmail), asc(companies.name));

  const bySender = new Map<string, typeof rows>();
  for (const r of rows) {
    const key = r.sender.trim().toLowerCase();
    bySender.set(key, [...(bySender.get(key) ?? []), r]);
  }

  let conflicts = 0;
  for (const [sender, group] of bySender) {
    if (new Set(group.map((g) => g.companyId)).size < 2) continue;
    conflicts++;
    console.log(`firm ${NR_FIRM_ID}  sender ${sender}`);
    for (const g of group) {
      console.log(`  - ${g.companyName} (${g.companyId}) source ${g.sourceId} [${g.status}]`);
    }
  }
  console.log(
    conflicts === 0
      ? "no conflicting senders"
      : `${conflicts} conflicting sender(s): remove all but one mapping for each`
  );
} finally {
  await closePool();
}
