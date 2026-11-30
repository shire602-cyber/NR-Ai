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
import { describe, expect, it, vi } from "vitest";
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
      // Another tenant's row is a 404 (QUEUE_ITEM_NOT_FOUND), never a 2xx or a 403.
      expect(r.status, r.text).toBe(404);
      expect(r.body.code).toBe("QUEUE_ITEM_NOT_FOUND");
    }
    const correct = await b.as.post(`${base(b)}/ai-gl/queue/${item.id}/correct`, {
      accountId: (await accountByCode(b, "5000")).id,
    });
    expect(correct.status, correct.text).toBe(404);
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

  it("[T-049] accept racing autopilot posts the item once, whichever wins the claim", async () => {
    const t = await h.createTenant({ name: "AiGlRace" });
    const item = await queueItem(t, { confidence: 0.95, amount: 75 });
    const [auto, acc] = await Promise.all([
      autoPost(t),
      t.as.post(`${base(t)}/ai-gl/queue/${item.id}/accept`, {}),
    ]);
    const forItem = await h.sql<{ id: string; idempotency_key: string }>(
      `SELECT id, idempotency_key FROM journal_entries
        WHERE company_id = $1 AND source = 'ai_gl' AND source_id = $2`,
      [t.company.id, item.id]
    );
    expect(forItem).toHaveLength(1);
    expect(forItem[0].idempotency_key).toBe(`ai-gl:${item.id}`);
    expect(auto.errors).toEqual([]);
    // The loser is told the item was already processed (or autopilot found nothing to claim).
    if (acc.status !== 200) expect(acc.body.code).toBe("QUEUE_ITEM_NOT_PENDING");
    expect(["accepted", "auto_posted"]).toContain((await queueRow(item.id)).status);
  });

  it("[T-049] autopilot on an item that is no longer pending posts nothing", async () => {
    const t = await h.createTenant({ name: "AiGlNotPending" });
    const item = await queueItem(t, { confidence: 0.95 });
    const rej = await t.as.post(`${base(t)}/ai-gl/queue/${item.id}/reject`, {});
    expect(rej.status, rej.text).toBe(200);
    expect(await autoPost(t)).toEqual({ posted: 0, errors: [] });
    expect(await entryCount(t)).toBe(0);
    expect((await queueRow(item.id)).status).toBe("rejected");
  });

  it("[T-049] correct and reject refuse an item whose draft was already posted", async () => {
    const t = await h.createTenant({ name: "AiGlPostedDraft" });
    const item = await queueItem(t, { confidence: 0.95 });
    expect(await autoPost(t)).toEqual({ posted: 1, errors: [] });
    const { journal_entry_id: entryId } = await queueRow(item.id);
    // Someone posts the draft from the journal screen.
    await h.sql(`UPDATE journal_entries SET status = 'posted' WHERE id = $1`, [entryId]);

    const other = (await accountByCode(t, "5100")).id;
    const correct = await t.as.post(`${base(t)}/ai-gl/queue/${item.id}/correct`, {
      accountId: other,
    });
    expect(correct.status, correct.text).toBe(400);
    expect(correct.body.code).toBe("QUEUE_ITEM_NOT_PENDING");
    const reject = await t.as.post(`${base(t)}/ai-gl/queue/${item.id}/reject`, {});
    expect(reject.status, reject.text).toBe(400);
    expect(reject.body.code).toBe("QUEUE_ITEM_NOT_PENDING");

    expect(await entryCount(t)).toBe(1);
    expect(await queueRow(item.id)).toEqual({ status: "auto_posted", journal_entry_id: entryId });
  });

  it("[T-049] a bank-linked item raced by accept and autopilot makes one entry and one match", async () => {
    const t = await h.createTenant({ name: "AiGlBankRace" });
    const item = await queueItem(t, { confidence: 0.95, amount: 60 });
    const gl = await accountByCode(t, "1020");
    const [bank] = await h.sql<{ id: string }>(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
       VALUES ($1, 'Race bank', 'Other', 'AED', $2) RETURNING id`,
      [t.company.id, gl.id]
    );
    const [line] = await h.sql<{ id: string }>(
      `INSERT INTO bank_transactions
         (company_id, bank_statement_account_id, bank_account_id, transaction_date, description, amount)
       VALUES ($1, $2, $3, '2026-10-05', 'T-049 OFFICE RENT', -60) RETURNING id`,
      [t.company.id, bank.id, gl.id]
    );
    await h.sql(`UPDATE ai_gl_queue SET bank_transaction_id = $1 WHERE id = $2`, [
      line.id,
      item.id,
    ]);
    await Promise.all([autoPost(t), t.as.post(`${base(t)}/ai-gl/queue/${item.id}/accept`, {})]);
    // Bank-linked entries carry the bank match source, so count through the matches.

    const matches = await h.sql(
      `SELECT id, journal_entry_id FROM bank_transaction_matches WHERE company_id = $1 AND bank_transaction_id = $2`,
      [t.company.id, line.id]
    );
    expect(matches).toHaveLength(1);
    expect(new Set(matches.map((m) => m.journal_entry_id)).size).toBe(1);
    expect(matches.every((m) => m.journal_entry_id)).toBe(true);
    const forLine = await h.sql(
      `SELECT DISTINCT journal_entry_id FROM bank_transaction_matches
        WHERE company_id = $1 AND bank_transaction_id = $2 AND journal_entry_id IS NOT NULL`,
      [t.company.id, line.id]
    );
    expect(forLine).toHaveLength(1);
    const q = await queueRow(item.id);
    expect(["accepted", "auto_posted"]).toContain(q.status);
    expect(q.journal_entry_id).toBe(matches[0].journal_entry_id);
  });

  it("[T-049] a committed draft whose queue update failed is adopted, never replayed as posted", async () => {
    const t = await h.createTenant({ name: "AiGlAdopt" });
    const { pool } = await import("../../server/db");
    const real = pool.query.bind(pool);
    const failOnce = async (kind: "accept" | "correct") => {
      const item = await queueItem(t, {
        confidence: 0.95,
        amount: 33 + (kind === "accept" ? 0 : 1),
      });
      let failed = false;
      const spy = vi.spyOn(pool, "query").mockImplementation(((
        sql: unknown,
        ...rest: unknown[]
      ) => {
        if (
          !failed &&
          typeof sql === "string" &&
          sql.includes("status = 'auto_posted'") &&
          sql.includes("journal_entry_id = $1")
        ) {
          failed = true;
          return Promise.reject(new Error("injected queue update failure"));
        }
        return (real as (...a: unknown[]) => unknown)(sql, ...rest);
      }) as typeof pool.query);
      const auto = await autoPost(t);
      spy.mockRestore();
      expect(failed).toBe(true);
      expect(auto.posted).toBe(0);
      // The draft committed; the item went back to the queue with no link.
      expect(await queueRow(item.id)).toEqual({ status: "pending_review", journal_entry_id: null });
      expect(await entryCount(t, "draft")).toBe(1);
      return item;
    };

    const a = await failOnce("accept");
    const acc = await t.as.post(`${base(t)}/ai-gl/queue/${a.id}/accept`, {});
    expect(acc.status, acc.text).toBe(200);
    const aRows = await h.sql<{ status: string }>(
      `SELECT status FROM journal_entries WHERE company_id = $1 AND source_id = $2`,
      [t.company.id, a.id]
    );
    expect(aRows).toEqual([{ status: "posted" }]);

    const b = await failOnce("correct");
    const other = (await accountByCode(t, "5100")).id;
    const cor = await t.as.post(`${base(t)}/ai-gl/queue/${b.id}/correct`, { accountId: other });
    expect(cor.status, cor.text).toBe(200);
    const bRows = await h.sql<{ status: string; account_id: string }>(
      `SELECT e.status, l.account_id FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id
        WHERE e.company_id = $1 AND e.source = 'ai_gl' AND e.source_id = $2 AND l.debit > 0`,
      [t.company.id, b.id]
    );
    expect(bRows).toEqual([{ status: "posted", account_id: other }]);
  });

  describe("[T-066] a committed entry whose queue update failed is resolved by identity", () => {
    // Fail the first matching query once, after the ledger work behind it committed.
    async function failNext(pattern: string) {
      const { pool } = await import("../../server/db");
      const real = pool.query.bind(pool);
      let failed = false;
      const spy = vi.spyOn(pool, "query").mockImplementation(((
        sql: unknown,
        ...rest: unknown[]
      ) => {
        if (!failed && typeof sql === "string" && sql.includes(pattern)) {
          failed = true;
          return Promise.reject(new Error("injected queue update failure"));
        }
        return (real as (...a: unknown[]) => unknown)(sql, ...rest);
      }) as typeof pool.query);
      return () => {
        spy.mockRestore();
        expect(failed).toBe(true);
      };
    }
    async function liveEntries(t: Tenant, itemId: string) {
      const rows = await h.sql<{ status: string; account_id: string; fils: string }>(
        `SELECT e.status, l.account_id, round(l.debit * 100)::text AS fils
           FROM journal_entries e JOIN journal_lines l ON l.entry_id = e.id AND l.debit > 0
          WHERE e.company_id = $1 AND e.source = 'ai_gl' AND e.source_id = $2
            AND e.status IN ('draft', 'posted') AND e.reversed_by_entry_id IS NULL
            AND e.entry_kind <> 'reversal'`,
        [t.company.id, itemId]
      );
      return rows.map((r) => ({ status: r.status, account: r.account_id, fils: Number(r.fils) }));
    }
    const act = (t: Tenant, id: string, action: string, accountId?: string) =>
      t.as.post(`${base(t)}/ai-gl/queue/${id}/${action}`, accountId ? { accountId } : {});
    async function drafted(t: Tenant, amount: number, injectAutopilot = false) {
      const item = await queueItem(t, { confidence: 0.95, amount });
      if (injectAutopilot) {
        const done = await failNext("status = 'auto_posted'");
        await autoPost(t);
        done();
        expect(await queueRow(item.id)).toEqual({
          status: "pending_review",
          journal_entry_id: null,
        });
      } else {
        await autoPost(t);
      }
      return item;
    }

    it("correct(X) fails after commit: correct(Y), reject and accept are refused, correct(X) adopts it", async () => {
      const t = await h.createTenant({ name: "AiGlAdoptCorrect" });
      const x = (await accountByCode(t, "5100")).id;
      const y = (await accountByCode(t, "5110")).id;
      const item = await drafted(t, 51, true);
      const done = await failNext("status = 'corrected'");
      expect((await act(t, item.id, "correct", x)).status).toBe(500);
      done();
      expect(await liveEntries(t, item.id)).toEqual([{ status: "posted", account: x, fils: 5100 }]);

      for (const [action, acct] of [
        ["correct", y],
        ["reject", undefined],
        ["accept", undefined],
      ] as const) {
        const r = await act(t, item.id, action, acct);
        expect(r.status, action).not.toBe(200);
        expect(r.body.code, action).toBe("QUEUE_ITEM_NOT_PENDING");
        expect(await liveEntries(t, item.id), action).toEqual([
          { status: "posted", account: x, fils: 5100 },
        ]);
      }
      const classified = await h.sql(
        `SELECT 1 FROM transaction_classifications WHERE company_id = $1`,
        [t.company.id]
      );
      expect(classified).toHaveLength(0);

      const ok = await act(t, item.id, "correct", x);
      expect(ok.status, ok.text).toBe(200);
      const q = await queueRow(item.id);
      expect(q.status).toBe("corrected");
      expect(q.journal_entry_id).not.toBeNull();
      expect(await liveEntries(t, item.id)).toEqual([{ status: "posted", account: x, fils: 5100 }]);
    });

    it("a draft adopted from autopilot, then a failed correct, then a retry posts exactly one entry", async () => {
      const t = await h.createTenant({ name: "AiGlAdoptRetry" });
      const x = (await accountByCode(t, "5100")).id;
      const item = await drafted(t, 52, true);
      expect(await liveEntries(t, item.id)).toEqual([
        { status: "draft", account: item.accountId, fils: 5200 },
      ]);
      const done = await failNext("status = 'corrected'");
      expect((await act(t, item.id, "correct", x)).status).toBe(500);
      done();
      const retry = await act(t, item.id, "correct", x);
      expect(retry.status, retry.text).toBe(200);
      expect(await liveEntries(t, item.id)).toEqual([{ status: "posted", account: x, fils: 5200 }]);
      expect((await queueRow(item.id)).status).toBe("corrected");
    });

    it("a failed correct with no autopilot draft, then a retry, posts exactly one entry", async () => {
      const t = await h.createTenant({ name: "AiGlAdoptPlain" });
      const x = (await accountByCode(t, "5100")).id;
      const item = await queueItem(t, { confidence: 0.5, amount: 53 });
      const done = await failNext("status = 'corrected'");
      expect((await act(t, item.id, "correct", x)).status).toBe(500);
      done();
      expect((await act(t, item.id, "correct", x)).status).toBe(200);
      expect(await liveEntries(t, item.id)).toEqual([{ status: "posted", account: x, fils: 5300 }]);
    });

    it("accept fails after posting, then a retry adopts the posted entry once", async () => {
      const t = await h.createTenant({ name: "AiGlAdoptAccept" });
      const item = await drafted(t, 54, true);
      const done = await failNext("status = 'accepted'");
      expect((await act(t, item.id, "accept")).status).toBe(500);
      done();
      const retry = await act(t, item.id, "accept");
      expect(retry.status, retry.text).toBe(200);
      expect(await liveEntries(t, item.id)).toEqual([
        { status: "posted", account: item.accountId, fils: 5400 },
      ]);
      const q = await queueRow(item.id);
      expect(q.status).toBe("accepted");
      expect(q.journal_entry_id).not.toBeNull();
    });
  });

  it("[T-066] a bank-linked draft whose queue update failed is adopted through its bank match", async () => {
    const t = await h.createTenant({ name: "AiGlBankAdopt" });
    const { pool } = await import("../../server/db");
    const real = pool.query.bind(pool);
    const gl = await accountByCode(t, "1020");
    const other = (await accountByCode(t, "5100")).id;
    const [bank] = await h.sql<{ id: string }>(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
       VALUES ($1, 'Adopt bank', 'Other', 'AED', $2) RETURNING id`,
      [t.company.id, gl.id]
    );
    const draftBankItem = async (amount: number) => {
      const item = await queueItem(t, { confidence: 0.95, amount });
      const [line] = await h.sql<{ id: string }>(
        `INSERT INTO bank_transactions
           (company_id, bank_statement_account_id, bank_account_id, transaction_date, description, amount)
         VALUES ($1, $2, $3, '2026-10-05', 'T-066 OFFICE RENT', $4) RETURNING id`,
        [t.company.id, bank.id, gl.id, -amount]
      );
      await h.sql(`UPDATE ai_gl_queue SET bank_transaction_id = $1 WHERE id = $2`, [
        line.id,
        item.id,
      ]);
      let failed = false;
      const spy = vi.spyOn(pool, "query").mockImplementation(((
        sql: unknown,
        ...rest: unknown[]
      ) => {
        if (
          !failed &&
          typeof sql === "string" &&
          sql.includes("status = 'auto_posted'") &&
          sql.includes("journal_entry_id = $1")
        ) {
          failed = true;
          return Promise.reject(new Error("injected queue update failure"));
        }
        return (real as (...a: unknown[]) => unknown)(sql, ...rest);
      }) as typeof pool.query);
      await autoPost(t);
      spy.mockRestore();
      expect(failed).toBe(true);
      // The pending match and its draft committed; the item went back with no link.
      expect(await queueRow(item.id)).toEqual({ status: "pending_review", journal_entry_id: null });
      return { item, lineId: line.id };
    };
    const state = async (lineId: string) => {
      const live = await h.sql<{ status: string; debit_account: string | null; match: string }>(
        `SELECT e.status, m.status AS match,
                (SELECT l.account_id FROM journal_lines l WHERE l.entry_id = e.id AND l.debit > 0 LIMIT 1) AS debit_account
           FROM bank_transaction_matches m
           JOIN journal_entries e ON e.id = m.journal_entry_id
          WHERE m.company_id = $1 AND m.bank_transaction_id = $2 AND m.status <> 'reversed'`,
        [t.company.id, lineId]
      );
      const [tx] = await h.sql<{ is_reconciled: boolean }>(
        `SELECT is_reconciled FROM bank_transactions WHERE id = $1`,
        [lineId]
      );
      return { live, reconciled: tx.is_reconciled };
    };

    const a = await draftBankItem(41);
    const acc = await t.as.post(`${base(t)}/ai-gl/queue/${a.item.id}/accept`, {});
    expect(acc.status, acc.text).toBe(200);
    const sa = await state(a.lineId);
    expect(sa.live).toHaveLength(1);
    expect(sa.live[0]).toMatchObject({
      status: "posted",
      match: "active",
      debit_account: a.item.accountId,
    });
    expect(sa.reconciled).toBe(true);
    const qa = await queueRow(a.item.id);
    expect(qa.status).toBe("accepted");
    expect(qa.journal_entry_id).not.toBeNull();

    const b = await draftBankItem(42);
    const cor = await t.as.post(`${base(t)}/ai-gl/queue/${b.item.id}/correct`, {
      accountId: other,
    });
    expect(cor.status, cor.text).toBe(200);
    const sb = await state(b.lineId);
    expect(sb.live).toHaveLength(1);
    expect(sb.live[0]).toMatchObject({ status: "posted", match: "active", debit_account: other });
    expect(sb.reconciled).toBe(true);
    const qb = await queueRow(b.item.id);
    expect(qb.status).toBe("corrected");
    expect(qb.journal_entry_id).not.toBeNull();

    const c = await draftBankItem(43);
    const rej = await t.as.post(`${base(t)}/ai-gl/queue/${c.item.id}/reject`, {});
    expect(rej.status, rej.text).toBe(200);
    const sc = await state(c.lineId);
    expect(sc.live).toHaveLength(0);
    expect(sc.reconciled).toBe(false);
    const matchesC = await h.sql<{ status: string }>(
      `SELECT status FROM bank_transaction_matches WHERE company_id = $1 AND bank_transaction_id = $2`,
      [t.company.id, c.lineId]
    );
    expect(matchesC.every((m) => m.status === "reversed")).toBe(true);
    expect(await queueRow(c.item.id)).toEqual({ status: "rejected", journal_entry_id: null });
  });

  describe("[T-070] bank-linked entries whose queue update failed, item side vs bank side", () => {
    async function setup(name: string) {
      const t = await h.createTenant({ name });
      const { pool } = await import("../../server/db");
      const real = pool.query.bind(pool);
      const gl = await accountByCode(t, "1020");
      const other = (await accountByCode(t, "5100")).id;
      const [bank] = await h.sql<{ id: string }>(
        `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
         VALUES ($1, 'T-070 bank', 'Other', 'AED', $2) RETURNING id`,
        [t.company.id, gl.id]
      );
      const failNext = (pattern: string, also?: string) => {
        let failed = false;
        const spy = vi.spyOn(pool, "query").mockImplementation(((
          sql: unknown,
          ...rest: unknown[]
        ) => {
          if (
            !failed &&
            typeof sql === "string" &&
            sql.includes(pattern) &&
            (!also || sql.includes(also))
          ) {
            failed = true;
            return Promise.reject(new Error("injected queue update failure"));
          }
          return (real as (...a: unknown[]) => unknown)(sql, ...rest);
        }) as typeof pool.query);
        return () => {
          spy.mockRestore();
          expect(failed).toBe(true);
        };
      };
      // A bank-linked item whose autopilot draft committed but was never linked.
      const draftBankItem = async (
        amount: number,
        opts: { inflow?: boolean; accountCode?: string } = {}
      ) => {
        const item = await queueItem(t, {
          confidence: 0.95,
          amount,
          accountCode: opts.accountCode,
        });
        const [line] = await h.sql<{ id: string }>(
          `INSERT INTO bank_transactions
             (company_id, bank_statement_account_id, bank_account_id, transaction_date, description, amount)
           VALUES ($1, $2, $3, '2026-10-05', 'T-070 OFFICE RENT', $4) RETURNING id`,
          [t.company.id, bank.id, gl.id, opts.inflow ? amount : -amount]
        );
        await h.sql(`UPDATE ai_gl_queue SET bank_transaction_id = $1 WHERE id = $2`, [
          line.id,
          item.id,
        ]);
        const done = failNext("status = 'auto_posted'", "journal_entry_id = $1");
        await autoPost(t);
        done();
        expect(await queueRow(item.id)).toEqual({
          status: "pending_review",
          journal_entry_id: null,
        });
        return { item, lineId: line.id };
      };
      const live = (lineId: string) =>
        h.sql<{
          status: string;
          debit_account: string | null;
          item_account: string | null;
          match: string;
        }>(
          `SELECT e.status, m.status AS match,
                  (SELECT l.account_id FROM journal_lines l WHERE l.entry_id = e.id AND l.debit > 0 LIMIT 1) AS debit_account,
                  (SELECT l.account_id FROM journal_lines l WHERE l.entry_id = e.id AND l.account_id <> $3 LIMIT 1) AS item_account
             FROM bank_transaction_matches m
             JOIN journal_entries e ON e.id = m.journal_entry_id
            WHERE m.company_id = $1 AND m.bank_transaction_id = $2 AND m.status <> 'reversed'`,
          [t.company.id, lineId, gl.id]
        );
      const liveCount = async (lineId: string) => (await live(lineId)).length;
      const act = (id: string, action: string, accountId?: string) =>
        t.as.post(`${base(t)}/ai-gl/queue/${id}/${action}`, accountId ? { accountId } : {});
      return { t, gl, other, failNext, draftBankItem, live, liveCount, act };
    }

    it("failed correct: the bank GL account is never the item side, the retry adopts the entry once", async () => {
      const { gl, other, failNext, draftBankItem, live, act } = await setup("AiGlBankFailCorrect");
      const x = await draftBankItem(61);
      const done = failNext("status = 'corrected'");
      expect((await act(x.item.id, "correct", other)).status).toBe(500);
      done();
      expect(await live(x.lineId)).toMatchObject([
        { status: "posted", match: "active", debit_account: other },
      ]);

      // Neither the bank's own GL account nor the original suggestion is what was posted.
      for (const accountId of [gl.id, x.item.accountId]) {
        const r = await act(x.item.id, "correct", accountId);
        expect(r.status).not.toBe(200);
        expect(r.body.code).toBe("QUEUE_ITEM_NOT_PENDING");
      }
      const refused = await act(x.item.id, "reject");
      expect(refused.body.code).toBe("QUEUE_ITEM_NOT_PENDING");
      expect(await live(x.lineId)).toHaveLength(1);

      const ok = await act(x.item.id, "correct", other);
      expect(ok.status, ok.text).toBe(200);
      expect(await live(x.lineId)).toMatchObject([
        { status: "posted", match: "active", debit_account: other },
      ]);
      const q = await queueRow(x.item.id);
      expect(q.status).toBe("corrected");
      expect(q.journal_entry_id).not.toBeNull();
    });

    it("failed accept: the retry adopts the posted entry; a correct to another account is refused", async () => {
      const { other, failNext, draftBankItem, live, act } = await setup("AiGlBankFailAccept");
      const x = await draftBankItem(62);
      const done = failNext("status = 'accepted'");
      expect((await act(x.item.id, "accept")).status).toBe(500);
      done();
      expect(await live(x.lineId)).toMatchObject([
        { status: "posted", match: "active", debit_account: x.item.accountId },
      ]);
      const wrong = await act(x.item.id, "correct", other);
      expect(wrong.status).not.toBe(200);
      expect(wrong.body.code).toBe("QUEUE_ITEM_NOT_PENDING");

      const retry = await act(x.item.id, "accept");
      expect(retry.status, retry.text).toBe(200);
      expect(await live(x.lineId)).toHaveLength(1);
      const q = await queueRow(x.item.id);
      expect(q.status).toBe("accepted");
      expect(q.journal_entry_id).not.toBeNull();
      const [tx] = await h.sql<{ is_reconciled: boolean }>(
        `SELECT is_reconciled FROM bank_transactions WHERE id = $1`,
        [x.lineId]
      );
      expect(tx.is_reconciled).toBe(true);
    });

    it("an unmatched entry is never replayed: the next post gets its own key and entry", async () => {
      const { other, draftBankItem, live, act } = await setup("AiGlBankDead");
      const x = await draftBankItem(63);
      // Reject unmatches the draft (its key is spent); reopen the item and post it again.
      expect((await act(x.item.id, "reject")).status).toBe(200);
      expect(await live(x.lineId)).toHaveLength(0);
      await h.sql(`UPDATE ai_gl_queue SET status = 'pending_review' WHERE id = $1`, [x.item.id]);
      const ok = await act(x.item.id, "correct", other);
      expect(ok.status, ok.text).toBe(200);
      expect(await live(x.lineId)).toMatchObject([{ status: "posted", debit_account: other }]);
    });

    it("an inflow item (income from a deposit) sits on the credit side; the bank GL is still refused", async () => {
      const { gl, failNext, draftBankItem, live, act } = await setup("AiGlBankInflow");
      const x = await draftBankItem(64, { inflow: true, accountCode: "4010" });
      const done = failNext("status = 'accepted'");
      expect((await act(x.item.id, "accept")).status).toBe(500);
      done();
      const rows = await live(x.lineId);
      expect(rows).toHaveLength(1);
      // Deposit: debit bank, credit income. The item side is the income account, not the bank GL.
      expect(rows[0]).toMatchObject({ status: "posted", match: "active", debit_account: gl.id });
      expect(rows[0].item_account).toBe(x.item.accountId);
      const refused = await act(x.item.id, "correct", gl.id);
      expect(refused.body.code).toBe("QUEUE_ITEM_NOT_PENDING");
      const retry = await act(x.item.id, "accept");
      expect(retry.status, retry.text).toBe(200);
      expect(await live(x.lineId)).toHaveLength(1);
      expect((await queueRow(x.item.id)).status).toBe("accepted");
    });

    it("a draft unmatched on Banking after a failed queue update: accept and autopilot both post once", async () => {
      for (const via of ["accept", "autopilot"] as const) {
        const { t, draftBankItem, liveCount, act } = await setup(`AiGlBankUnmatched-${via}`);
        const x = await draftBankItem(65);
        expect(await liveCount(x.lineId)).toBe(1);
        const { unmatchTransaction } =
          await import("../../server/services/bank-reconciliation.service");
        await unmatchTransaction({
          companyId: t.company.id,
          transactionId: x.lineId,
          actorId: t.user.id,
          reason: "T-070 unmatched on Banking",
        });
        expect(await liveCount(x.lineId)).toBe(0);
        expect((await queueRow(x.item.id)).journal_entry_id).toBeNull();

        if (via === "accept") {
          const r = await act(x.item.id, "accept");
          expect(r.status, r.text).toBe(200);
          expect((await queueRow(x.item.id)).status).toBe("accepted");
        } else {
          const r = await autoPost(t);
          expect(r.errors).toEqual([]);
          expect(r.posted).toBe(1);
          expect((await queueRow(x.item.id)).status).toBe("auto_posted");
        }
        expect(await liveCount(x.lineId)).toBe(1);
      }
    });
  });
});
