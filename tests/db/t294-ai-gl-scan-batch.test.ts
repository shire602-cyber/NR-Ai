/**
 * T-294: one AI GL scan makes at most MAX_NEW_CLASSIFICATIONS_PER_SCAN model calls and reports the
 * lines it left (`remaining`); the next scan picks them up with no duplicate queue rows. Rule
 * matches make no model call and are never starved by the cap. The scheduler scan skips
 * soft-deleted companies.
 *
 * The scan writes ai_gl_queue only; it never touches the journal.
 */
import { describe, expect, it, vi } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

process.env.OPENAI_API_KEY = "sk-test-t294";

const provider = vi.hoisted(() => ({ calls: 0, accountId: "" }));

vi.mock("../../server/services/ai/openai-client", async () => {
  const actual = await vi.importActual<any>("../../server/services/ai/openai-client");
  return {
    ...actual,
    createOpenAI: () => ({
      chat: {
        completions: {
          create: async () => {
            provider.calls++;
            return {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      accountId: provider.accountId,
                      accountName: "Office",
                      category: "expense",
                      confidence: 0.9,
                      reason: "Looks like office spend",
                    }),
                  },
                },
              ],
            };
          },
        },
      },
    }),
  };
});
vi.mock("../../server/services/ai/usage-meter", async () => {
  const actual = await vi.importActual<any>("../../server/services/ai/usage-meter");
  return { ...actual, createMeteredOpenAI: (client: unknown) => client };
});

const h = useHarness();

async function setup(name: string) {
  const t = await h.createTenant({ name });
  const gl = await accountByCode(t, "1020");
  const [bank] = await h.sql<{ id: string }>(
    `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
     VALUES ($1, 'T294 bank', 'Other', 'AED', $2) RETURNING id`,
    [t.company.id, gl.id]
  );
  return { t, gl, bankId: bank.id, expense: await accountByCode(t, "5000") };
}

async function bankLines(
  t: Tenant,
  prefix: string,
  count: number,
  bankId: string,
  glId: string
): Promise<void> {
  await h.sql(
    `INSERT INTO bank_transactions
       (company_id, bank_statement_account_id, bank_account_id, transaction_date, description, amount)
     SELECT $1, $2, $3, '2026-10-05', $4 || ' ' || g, -60 FROM generate_series(1, $5::int) g`,
    [t.company.id, bankId, glId, prefix, count]
  );
}

async function queueCount(t: Tenant): Promise<number> {
  const [{ n }] = await h.sql<{ n: string }>(
    `SELECT count(*)::text AS n FROM ai_gl_queue WHERE company_id = $1`,
    [t.company.id]
  );
  return Number(n);
}

async function loadService() {
  return import("../../server/services/autonomous-gl.service");
}

describe("T-294 AI GL scan caps model calls", () => {
  it("[T-294] default cap is 100", async () => {
    const svc = await loadService();
    expect(svc.MAX_NEW_CLASSIFICATIONS_PER_SCAN).toBe(100);
  });

  it("[T-294] the first scan stops at the cap, the second finishes the rest with no duplicates", async () => {
    const { scanAndClassifyTransactions } = await loadService();
    const { t, gl, bankId, expense } = await setup("T294Batch");
    provider.accountId = expense.id;
    const cap = 7;
    await bankLines(t, "T294 BATCH", cap + 10, bankId, gl.id);

    provider.calls = 0;
    const first = await scanAndClassifyTransactions(t.company.id, { maxModelCalls: cap });
    expect(provider.calls).toBe(cap);
    expect(first.scanned).toBe(cap + 10);
    expect(first.aiClassified).toBe(cap);
    expect(first.remaining).toBe(10);
    expect(await queueCount(t)).toBe(cap);

    provider.calls = 0;
    const second = await scanAndClassifyTransactions(t.company.id, { maxModelCalls: 10 });
    expect(provider.calls).toBe(10);
    expect(second.scanned).toBe(10);
    expect(second.aiClassified).toBe(10);
    expect(second.remaining).toBe(0);
    expect(await queueCount(t)).toBe(cap + 10);

    const dupes = await h.sql<{ bank_transaction_id: string }>(
      `SELECT bank_transaction_id FROM ai_gl_queue WHERE company_id = $1
        GROUP BY bank_transaction_id HAVING count(*) > 1`,
      [t.company.id]
    );
    expect(dupes).toHaveLength(0);

    // Nothing journals from a scan.
    const [{ je }] = await h.sql<{ je: string }>(
      `SELECT count(*)::text AS je FROM journal_entries WHERE company_id = $1 AND source = 'ai_gl'`,
      [t.company.id]
    );
    expect(Number(je)).toBe(0);
  });

  it("[T-294] rule matches are not capped and make no model call", async () => {
    const { scanAndClassifyTransactions } = await loadService();
    const { t, gl, bankId, expense } = await setup("T294Rules");
    provider.accountId = expense.id;
    await h.sql(
      `INSERT INTO ai_company_rules (company_id, merchant_pattern, account_id, confidence, is_active)
       VALUES ($1, 't294 ruled', $2, 0.95, true)`,
      [t.company.id, expense.id]
    );
    await bankLines(t, "T294 RULED", 6, bankId, gl.id);
    await bankLines(t, "T294 MODEL", 4, bankId, gl.id);

    provider.calls = 0;
    const res = await scanAndClassifyTransactions(t.company.id, { maxModelCalls: 2 });
    expect(res.ruleMatched).toBe(6);
    expect(provider.calls).toBe(2);
    expect(res.aiClassified).toBe(2);
    expect(res.remaining).toBe(2);
    expect(await queueCount(t)).toBe(8);
  });

  it("[T-298] failed rescans are capped and counted in remaining beside new lines", async () => {
    const { scanAndClassifyTransactions, MAX_RESCANS_PER_SCAN } = await loadService();
    const { t, gl, bankId, expense } = await setup("T298Mixed");
    provider.accountId = expense.id;
    const failed = MAX_RESCANS_PER_SCAN + 5;
    const fresh = 20;
    const cap = 30;
    await bankLines(t, "T298 FAILED", failed, bankId, gl.id);
    // Each failed line already carries the blank queue row an earlier failed scan left behind.
    await h.sql(
      `INSERT INTO ai_gl_queue
         (company_id, bank_transaction_id, description, amount, transaction_date,
          ai_confidence, ai_reason, few_shot_examples_used, status)
       SELECT company_id, id, description, 60, transaction_date, 0, 'failed', 1, 'pending_review'
         FROM bank_transactions WHERE company_id = $1`,
      [t.company.id]
    );
    await bankLines(t, "T298 FRESH", fresh, bankId, gl.id);

    provider.calls = 0;
    const res = await scanAndClassifyTransactions(t.company.id, { maxModelCalls: cap });
    expect(res.scanned).toBe(failed + fresh);
    // 25 retries + 20 new lines want a call; the cap allows 30.
    expect(provider.calls).toBe(cap);
    expect(res.aiClassified).toBe(cap);
    // 5 retries skipped by the rescan cap + 15 lines past the model cap.
    expect(res.remaining).toBe(failed + fresh - cap);

    const [{ waiting }] = await h.sql<{ waiting: string }>(
      `SELECT count(*)::text AS waiting FROM bank_transactions bt
         LEFT JOIN ai_gl_queue q ON q.bank_transaction_id = bt.id AND q.company_id = bt.company_id
        WHERE bt.company_id = $1 AND q.suggested_account_id IS NULL`,
      [t.company.id]
    );
    expect(Number(waiting)).toBe(res.remaining);

    const [{ retried }] = await h.sql<{ retried: string }>(
      `SELECT count(*)::text AS retried FROM ai_gl_queue
        WHERE company_id = $1 AND suggested_account_id IS NOT NULL AND few_shot_examples_used >= 0
          AND description LIKE 'T298 FAILED%'`,
      [t.company.id]
    );
    expect(Number(retried)).toBeLessThanOrEqual(MAX_RESCANS_PER_SCAN);
  });

  it("[T-294] the scheduler scan skips a soft-deleted company", async () => {
    const { scanAndClassifyAllCompanies } = await loadService();
    const live = await setup("T294Live");
    const gone = await setup("T294Gone");
    provider.accountId = live.expense.id;
    await bankLines(live.t, "T294 LIVE", 2, live.bankId, live.gl.id);
    await bankLines(gone.t, "T294 GONE", 2, gone.bankId, gone.gl.id);
    await h.sql(`UPDATE companies SET deleted_at = now() WHERE id = $1`, [gone.t.company.id]);

    await scanAndClassifyAllCompanies();

    expect(await queueCount(live.t)).toBe(2);
    expect(await queueCount(gone.t)).toBe(0);
  });
});
