#!/usr/bin/env -S npx tsx
// READ ONLY (SELECTs only). Run this BEFORE setting SMTP_* on an environment that has had no mail
// provider. While no provider is configured, outbound mail piles up in email_outbox as
// `blocked_no_provider`; the first processOutbox tick after a provider appears re-queues the ones
// the rule below allows and sends them. This report shows what would go out at that moment, so
// the owner can cancel unwanted rows first.
//
// Usage:
//   DATABASE_URL=... npx tsx scripts/ops/email-cutover-report.ts
//
// Prints counts only: category x age band, how many rows the re-queue rule would pick up now, and
// the number of distinct recipients among them. Never prints the DB URL (host/db name only) or
// any email address. Writes nothing; the cancel SQL at the end is for the owner to run by hand.

import { pathToFileURL } from "node:url";

export type HeldRow = {
  category: string;
  sensitive: boolean;
  hasBody: boolean;
  ageSeconds: number;
};

export const AGE_BANDS = ["<1h", "1-24h", ">24h"] as const;
export type AgeBand = (typeof AGE_BANDS)[number];

export function ageBand(ageSeconds: number): AgeBand {
  if (ageSeconds < 3600) return "<1h";
  if (ageSeconds <= 86400) return "1-24h";
  return ">24h";
}

/**
 * Mirrors the blocked_no_provider re-queue in processOutbox (server/outbox/outbox.ts, the
 * `UPDATE email_outbox SET status = 'queued' ... WHERE status = 'blocked_no_provider'` statement).
 * Kept as a mirror, not shared, so outbox.ts behaviour and the in-flight retry work there stay
 * untouched; update both together. Rule: never portal_invite; sensitive rows only while
 * younger than 1h and still holding a body; other rows while younger than 24h.
 */
export function wouldRequeue(row: HeldRow): boolean {
  if (row.category === "portal_invite") return false;
  if (row.sensitive && !row.hasBody) return false;
  const windowSeconds = row.sensitive ? 3600 : 86400;
  return row.ageSeconds < windowSeconds;
}

export const CANCEL_SQL =
  "UPDATE email_outbox SET status='cancelled', html=NULL, text_body=NULL WHERE status='blocked_no_provider';";

async function main() {
  if (!process.env.DATABASE_URL) {
    console.error("DATABASE_URL is required");
    process.exit(2);
  }
  const { sql } = await import("drizzle-orm");
  const { closePool, db } = await import("../../server/db");
  try {
    const result = await db.execute(sql`
      SELECT status, category, sensitive, (html IS NOT NULL) AS has_body,
             EXTRACT(EPOCH FROM ((now() AT TIME ZONE 'UTC') - created_at))::float8 AS age_seconds,
             lower(to_address) AS recipient
        FROM email_outbox
       WHERE status IN ('blocked_no_provider', 'retrying')`);
    const rows = (result as unknown as { rows?: Array<Record<string, unknown>> }).rows ?? [];

    let target = "(unparseable)";
    try {
      const u = new URL(process.env.DATABASE_URL);
      target = `${u.hostname}${u.pathname}`;
    } catch {
      /* keep placeholder; never echo the raw URL */
    }
    console.log(`Target: ${target}`);

    const held = new Map<string, Map<string, number>>();
    const requeued = new Set<string>();
    let requeueCount = 0;
    let blockedCount = 0;
    for (const r of rows) {
      const status = String(r.status);
      const category = String(r.category);
      const age = Number(r.age_seconds);
      const key = `${status}\t${category}`;
      const bands = held.get(key) ?? new Map<string, number>();
      const band = ageBand(age);
      bands.set(band, (bands.get(band) ?? 0) + 1);
      held.set(key, bands);
      if (status === "blocked_no_provider") {
        blockedCount++;
        const row: HeldRow = {
          category,
          sensitive: Boolean(r.sensitive),
          hasBody: Boolean(r.has_body),
          ageSeconds: age,
        };
        if (wouldRequeue(row)) {
          requeueCount++;
          requeued.add(String(r.recipient));
        }
      }
    }

    console.log("\nstatus\tcategory\t" + AGE_BANDS.join("\t") + "\ttotal");
    for (const key of [...held.keys()].sort()) {
      const bands = held.get(key)!;
      const counts = AGE_BANDS.map((b) => bands.get(b) ?? 0);
      console.log(`${key}\t${counts.join("\t")}\t${counts.reduce((a, b) => a + b, 0)}`);
    }
    console.log(`\nblocked_no_provider rows: ${blockedCount}`);
    console.log(`Would be re-queued on the first tick after SMTP is set: ${requeueCount}`);
    console.log(`Distinct recipient addresses among those: ${requeued.size}`);
    console.log(
      "Note: `retrying` rows are retried regardless; they are listed for visibility only."
    );
    console.log("\nTo cancel ALL held rows instead (run by hand, before setting SMTP_*):");
    console.log(`  ${CANCEL_SQL}`);
  } finally {
    await closePool();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
