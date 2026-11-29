/**
 * T-026: guard rails on the autonomous AI GL posting path (server/services/autonomous-gl.service.ts).
 *
 * Existing coverage (s3-banking-ai, sweep-misc [W1A-02]) proves the happy paths and that another
 * tenant's queue item is refused; it does not pin the four guards below, which this file does:
 *
 *  1. confidence threshold: autopilot only drafts items with ai_confidence >= 0.85
 *     (autoPostHighConfidence, autonomous-gl.service.ts:474)
 *  2. locked period: createJournalEntryForQueueItem calls assertPeriodNotLocked before any write
 *     (autonomous-gl.service.ts:579), for autopilot and for a human accept
 *  3. tenancy: the queue item is loaded `WHERE id = $1 AND company_id = $2`
 *     (autonomous-gl.service.ts:733); autopilot only reads its own company's rows (line 473)
 *  4. idempotency: a processed item is refused with QUEUE_ITEM_NOT_PENDING (line 743) and the
 *     ledger idempotency key `ai-gl:<item>:...` (lines 609/647) dedupes the entry.
 *
 * Tenant-scoped assertions only: the DB is shared by every test in the file.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function queueItem(
  t: Tenant,
  opts: { confidence: number; date?: string; amount?: number; accountCode?: string }
) {
  const expense = await accountByCode(t, opts.accountCode ?? "5000");
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO ai_gl_queue (company_id, bank_transaction_id, description, amount, transaction_date,
                              suggested_account_id, suggested_category, ai_confidence, ai_reason, status)
     VALUES ($1, NULL, 'T-026 OFFICE RENT', $2, $3, $4, 'expense', $5, 'rule match', 'pending_review')
     RETURNING id`,
    [t.company.id, opts.amount ?? 500, opts.date ?? "2026-10-05", expense.id, opts.confidence]
  );
  return { id: rows[0].id, accountId: expense.id };
}

async function queueRow(id: string) {
  const rows = await h.sql<{ status: string; journal_entry_id: string | null }>(
    `SELECT status, journal_entry_id FROM ai_gl_queue WHERE id = $1`,
    [id]
  );
  return rows[0];
}

async function entryCount(t: Tenant, status?: string): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT count(*)::text AS n FROM journal_entries
      WHERE company_id = $1 AND source = 'ai_gl' AND ($2::text IS NULL OR status = $2)`,
    [t.company.id, status ?? null]
  );
  return Number(rows[0].n);
}

async function autoPost(t: Tenant) {
  const { autoPostHighConfidence } = await import("../../server/services/autonomous-gl.service");
  return autoPostHighConfidence(t.company.id);
}

describe("T-026 AI GL posting guard rails", () => {
  it("[T-026] below the 0.85 confidence threshold autopilot drafts nothing; at 0.85 it drafts", async () => {
    const t = await h.createTenant({ name: "AiGlConf" });
    const low = await queueItem(t, { confidence: 0.84 });
    const veryLow = await queueItem(t, { confidence: 0.3 });

    const none = await autoPost(t);
    expect(none).toEqual({ posted: 0, errors: [] });
    expect(await entryCount(t)).toBe(0);
    expect(await queueRow(low.id)).toEqual({ status: "pending_review", journal_entry_id: null });
    expect(await queueRow(veryLow.id)).toEqual({
      status: "pending_review",
      journal_entry_id: null,
    });

    const edge = await queueItem(t, { confidence: 0.85 });
    const some = await autoPost(t);
    expect(some).toEqual({ posted: 1, errors: [] });
    expect(await entryCount(t)).toBe(1);
    expect((await queueRow(edge.id)).status).toBe("auto_posted");
    // The below-threshold items are still untouched.
    expect((await queueRow(low.id)).status).toBe("pending_review");
    expect((await queueRow(veryLow.id)).status).toBe("pending_review");
  });

  it("[T-026] a locked period blocks autopilot and a human accept; nothing is posted", async () => {
    const t = await h.createTenant({ name: "AiGlLocked" });
    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, "2026-10-31", t.user.id, { lockType: "hard" });
    const item = await queueItem(t, { confidence: 0.95, date: "2026-10-05" });

    const auto = await autoPost(t);
    expect(auto.posted).toBe(0);
    expect(auto.errors).toHaveLength(1);
    expect(auto.errors[0]).toContain(item.id);
    expect(await entryCount(t)).toBe(0);
    expect(await queueRow(item.id)).toEqual({ status: "pending_review", journal_entry_id: null });

    const acc = await t.as.post(`${base(t)}/ai-gl/queue/${item.id}/accept`, {});
    expect(acc.status, acc.text).toBe(403);
    expect(acc.text).toContain("PERIOD_LOCKED");
    expect(await entryCount(t)).toBe(0);
    expect(await queueRow(item.id)).toEqual({ status: "pending_review", journal_entry_id: null });

    // The same item dated after the lock is allowed, so the refusal above is the lock, not the item.
    const open = await queueItem(t, { confidence: 0.95, date: "2026-11-05" });
    const ok = await t.as.post(`${base(t)}/ai-gl/queue/${open.id}/accept`, {});
    expect(ok.status, ok.text).toBe(200);
    expect(await entryCount(t, "posted")).toBe(1);
  });

  it("[T-026] another tenant's item is not found: nothing is posted, the row is untouched", async () => {
    const a = await h.createTenant({ name: "AiGlTenantA" });
    const b = await h.createSecondTenant();
    const item = await queueItem(a, { confidence: 0.95 });
    const before = await queueRow(item.id);

    // Autopilot for tenant B never reads tenant A's rows.
    expect(await autoPost(b)).toEqual({ posted: 0, errors: [] });

    for (const action of ["accept", "reject"] as const) {
      const r = await b.as.post(`${base(b)}/ai-gl/queue/${item.id}/${action}`, {});
      // QUEUE_ITEM_NOT_FOUND (autonomous-gl.service.ts:740); the route maps it to 400
      // (ai-gl.routes.ts:108), never a 2xx and never a 403 that would confirm the row exists.
      expect(r.status, r.text).not.toBe(403);
      expect(r.status, r.text).toBeGreaterThanOrEqual(400);
      expect(r.body.code).toBe("QUEUE_ITEM_NOT_FOUND");
    }
    const correct = await b.as.post(`${base(b)}/ai-gl/queue/${item.id}/correct`, {
      accountId: (await accountByCode(b, "5000")).id,
    });
    expect(correct.status, correct.text).toBeGreaterThanOrEqual(400);
    expect(correct.body.code).toBe("QUEUE_ITEM_NOT_FOUND");

    expect(await queueRow(item.id)).toEqual(before);
    expect(await entryCount(a)).toBe(0);
    expect(await entryCount(b)).toBe(0);
  });

  it("[T-026] posting the same item twice posts one balanced entry through the ledger kernel", async () => {
    const t = await h.createTenant({ name: "AiGlTwice" });
    const item = await queueItem(t, { confidence: 0.95, amount: 125.5 });

    const first = await t.as.post(`${base(t)}/ai-gl/queue/${item.id}/accept`, {});
    expect(first.status, first.text).toBe(200);
    const second = await t.as.post(`${base(t)}/ai-gl/queue/${item.id}/accept`, {});
    expect(second.status, second.text).toBe(400);
    expect(second.body.code).toBe("QUEUE_ITEM_NOT_PENDING");
    // A reject after acceptance is refused too and does not undo the posted entry.
    const reject = await t.as.post(`${base(t)}/ai-gl/queue/${item.id}/reject`, {});
    expect(reject.status, reject.text).toBe(400);
    expect(reject.body.code).toBe("QUEUE_ITEM_NOT_PENDING");

    expect(await entryCount(t)).toBe(1);
    const q = await queueRow(item.id);
    expect(q.status).toBe("accepted");
    const [je] = await h.sql<{ status: string; source: string; source_id: string }>(
      `SELECT status, source, source_id FROM journal_entries WHERE id = $1`,
      [q.journal_entry_id]
    );
    expect(je).toMatchObject({ status: "posted", source: "ai_gl", source_id: item.id });

    const lines = await h.sql<{ account_id: string; debit: string; credit: string }>(
      `SELECT account_id, debit::text, credit::text FROM journal_lines WHERE entry_id = $1`,
      [q.journal_entry_id]
    );
    expect(lines).toHaveLength(2);
    const debit = lines.reduce((s, l) => s + Number(l.debit), 0);
    const credit = lines.reduce((s, l) => s + Number(l.credit), 0);
    expect(debit).toBe(125.5);
    expect(credit).toBe(debit);
    expect(lines.find((l) => Number(l.debit) > 0)?.account_id).toBe(item.accountId);
  });

  it("[T-026] re-running autopilot and racing two accepts never creates a second entry", async () => {
    const t = await h.createTenant({ name: "AiGlIdem" });
    const drafted = await queueItem(t, { confidence: 0.9 });
    expect(await autoPost(t)).toEqual({ posted: 1, errors: [] });
    expect(await autoPost(t)).toEqual({ posted: 0, errors: [] });
    expect(await entryCount(t, "draft")).toBe(1);
    expect((await queueRow(drafted.id)).status).toBe("auto_posted");

    const raced = await queueItem(t, { confidence: 0.6, amount: 40 });
    const results = await Promise.all([
      t.as.post(`${base(t)}/ai-gl/queue/${raced.id}/accept`, {}),
      t.as.post(`${base(t)}/ai-gl/queue/${raced.id}/accept`, {}),
    ]);
    expect(results.some((r) => r.status === 200)).toBe(true);
    const forRaced = await h.sql(
      `SELECT id FROM journal_entries WHERE company_id = $1 AND source = 'ai_gl' AND source_id = $2`,
      [t.company.id, raced.id]
    );
    expect(forRaced).toHaveLength(1);
  });
});
