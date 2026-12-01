/**
 * T-067: an AI GL queue claim whose worker died ('processing' for ever) is released by the
 * gl.releaseStaleClaims sweep (releaseStaleQueueClaims) and then processed normally. The sweep
 * touches queue rows only: no journal entry is created, posted or removed by it.
 *
 * Tenant-scoped assertions only: the DB is shared by every test in the file.
 */
process.env.DB_POOL_MAX = "1";

import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function queueItem(t: Tenant, status: string, claimedAgo: string | null) {
  const expense = await accountByCode(t, "5000");
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO ai_gl_queue (company_id, bank_transaction_id, description, amount, transaction_date,
                              suggested_account_id, suggested_category, ai_confidence, ai_reason, status,
                              claimed_at)
     VALUES ($1, NULL, 'T-067 OFFICE RENT', 500, '2026-10-05', $2, 'expense', 0.95, 'rule match', $3,
             CASE WHEN $4::text IS NULL THEN NULL ELSE now() - $4::interval END)
     RETURNING id`,
    [t.company.id, expense.id, status, claimedAgo]
  );
  return rows[0].id;
}

async function queueRow(id: string) {
  const rows = await h.sql<{ status: string; claimed_at: string | null }>(
    `SELECT status, claimed_at FROM ai_gl_queue WHERE id = $1`,
    [id]
  );
  return rows[0];
}

async function entryCount(t: Tenant): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1`,
    [t.company.id]
  );
  return Number(rows[0].n);
}

describe("T-067 stale AI GL claims", () => {
  it("releases an old claim once, then autopilot processes it; a fresh claim is left alone", async () => {
    const t = await h.createTenant({ name: "T067" });
    const { releaseStaleQueueClaims } = await import("../../server/services/autonomous-gl.service");
    const stale = await queueItem(t, "processing", "1 hour");
    const fresh = await queueItem(t, "processing", "1 minute");
    const entriesBefore = await entryCount(t);

    await releaseStaleQueueClaims();

    expect(await queueRow(stale)).toMatchObject({ status: "pending_review", claimed_at: null });
    const freshRow = await queueRow(fresh);
    expect(freshRow.status).toBe("processing");
    expect(freshRow.claimed_at).not.toBeNull();
    // The sweep never writes to the ledger.
    expect(await entryCount(t)).toBe(entriesBefore);

    // Normal path: autopilot claims the released row (sets claimed_at) and drafts it.
    const { autoPostHighConfidence } = await import("../../server/services/autonomous-gl.service");
    const result = await autoPostHighConfidence(t.company.id);
    expect(result.errors).toEqual([]);
    const done = await queueRow(stale);
    expect(done.status).toBe("auto_posted");
    expect(done.claimed_at).toBeNull();
    expect((await queueRow(fresh)).status).toBe("processing");
  });

  it("two concurrent sweeps release the claim once and leave one audit row", async () => {
    const t = await h.createTenant({ name: "T067" });
    const { releaseStaleQueueClaims } = await import("../../server/services/autonomous-gl.service");
    const id = await queueItem(t, "processing", "2 hours");

    const [a, b] = await Promise.all([releaseStaleQueueClaims(), releaseStaleQueueClaims()]);
    expect(a.released + b.released).toBeGreaterThanOrEqual(1);

    expect((await queueRow(id)).status).toBe("pending_review");
    const audits = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM audit_logs
        WHERE company_id = $1 AND action = 'ai_gl_claim_released' AND resource_id = $2`,
      [t.company.id, id]
    );
    expect(Number(audits[0].n)).toBe(1);
  });

  it("a legacy claim with no claimed_at is adopted, not released, on the first sweep", async () => {
    const t = await h.createTenant({ name: "T067" });
    const { releaseStaleQueueClaims } = await import("../../server/services/autonomous-gl.service");
    const id = await queueItem(t, "processing", null);

    await releaseStaleQueueClaims();

    const row = await queueRow(id);
    expect(row.status).toBe("processing");
    expect(row.claimed_at).not.toBeNull();
  });

  it("restores 'auto_posted' when the stale claim already has an entry linked", async () => {
    const t = await h.createTenant({ name: "T067" });
    const { releaseStaleQueueClaims } = await import("../../server/services/autonomous-gl.service");
    const id = await queueItem(t, "pending_review", null);
    // Autopilot drafts the entry through the ledger and links it.
    const { autoPostHighConfidence } = await import("../../server/services/autonomous-gl.service");
    await autoPostHighConfidence(t.company.id);
    expect((await queueRow(id)).status).toBe("auto_posted");
    // Simulate a later claim whose worker died.
    await h.sql(
      `UPDATE ai_gl_queue SET status = 'processing', claimed_at = now() - interval '1 hour'
        WHERE id = $1`,
      [id]
    );

    await releaseStaleQueueClaims();

    expect((await queueRow(id)).status).toBe("auto_posted");
  });
});
