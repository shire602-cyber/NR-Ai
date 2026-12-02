/**
 * T-220: a queue row written because the AI provider failed (or no key was set) is re-classified
 * in place on the next scan, instead of being skipped forever by the `q.id IS NULL` join.
 *
 * The scan writes ai_gl_queue only; it never touches the journal.
 */
import { describe, expect, it, vi } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

process.env.OPENAI_API_KEY = "sk-test-t220";

const provider = vi.hoisted(() => ({ mode: "throw" as "throw" | "ok", accountId: "", calls: 0 }));

vi.mock("../../server/services/ai/openai-client", async () => {
  const actual = await vi.importActual<any>("../../server/services/ai/openai-client");
  return {
    ...actual,
    createOpenAI: () => ({
      chat: {
        completions: {
          create: async () => {
            provider.calls++;
            if (provider.mode === "throw") {
              throw new Error("upstream 503 secret-provider-detail");
            }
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

async function bankLine(t: Tenant, description: string, bankId: string, glId: string) {
  const [line] = await h.sql<{ id: string }>(
    `INSERT INTO bank_transactions
       (company_id, bank_statement_account_id, bank_account_id, transaction_date, description, amount)
     VALUES ($1, $2, $3, '2026-10-05', $4, -60) RETURNING id`,
    [t.company.id, bankId, glId, description]
  );
  return line.id;
}

async function queueFor(lineId: string) {
  return h.sql<any>(
    `SELECT id, status, suggested_account_id, ai_confidence::float8 AS ai_confidence, ai_reason,
            journal_entry_id, claimed_at
       FROM ai_gl_queue WHERE bank_transaction_id = $1`,
    [lineId]
  );
}

describe("T-220 AI GL scan re-classifies failed rows", () => {
  it("[T-220] a row stored by a provider failure gets a suggestion on the next scan, in place", async () => {
    const t = await h.createTenant({ name: "AiGlRescan" });
    const expense = await accountByCode(t, "5000");
    const gl = await accountByCode(t, "1020");
    const [bank] = await h.sql<{ id: string }>(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
       VALUES ($1, 'Rescan bank', 'Other', 'AED', $2) RETURNING id`,
      [t.company.id, gl.id]
    );
    const failedLine = await bankLine(t, "T-220 FAILED ROW", bank.id, gl.id);
    const reviewedLine = await bankLine(t, "T-220 REVIEWED ROW", bank.id, gl.id);
    const claimedLine = await bankLine(t, "T-220 CLAIMED ROW", bank.id, gl.id);
    for (const [line, status, claimed] of [
      [reviewedLine, "rejected", false],
      [claimedLine, "pending_review", true],
    ] as const) {
      await h.sql(
        `INSERT INTO ai_gl_queue (company_id, bank_transaction_id, description, amount,
                                  transaction_date, ai_confidence, ai_reason, status, claimed_at)
         VALUES ($1, $2, 'seed', 60, '2026-10-05', 0, 'seeded', $3, ${claimed ? "now()" : "NULL"})`,
        [t.company.id, line, status]
      );
    }
    const { scanAndClassifyTransactions } =
      await import("../../server/services/autonomous-gl.service");
    provider.accountId = expense.id;

    // 1. The provider throws: the failed line is stored with zero confidence and no suggestion.
    provider.mode = "throw";
    await scanAndClassifyTransactions(t.company.id);
    const [failed1] = await queueFor(failedLine);
    expect(failed1.ai_confidence).toBe(0);
    expect(failed1.suggested_account_id).toBeNull();
    // The customer never sees the raw provider error text.
    expect(failed1.ai_reason).not.toContain("secret-provider-detail");
    expect(failed1.ai_reason).not.toContain("503");

    // 2. The provider recovers: the same row is classified in place.
    provider.mode = "ok";
    const res = await scanAndClassifyTransactions(t.company.id);
    expect(res.aiClassified).toBe(1);
    const rows = await queueFor(failedLine);
    expect(rows).toHaveLength(1);
    expect(rows[0].id).toBe(failed1.id);
    expect(rows[0].suggested_account_id).toBe(expense.id);
    expect(rows[0].ai_confidence).toBeCloseTo(0.9);
    expect(rows[0].status).toBe("pending_review");
    expect(rows[0].journal_entry_id).toBeNull();

    // 3. A reviewed row and a claimed row are left exactly as they were.
    const [reviewed] = await queueFor(reviewedLine);
    expect(reviewed.status).toBe("rejected");
    expect(reviewed.suggested_account_id).toBeNull();
    expect(reviewed.ai_reason).toBe("seeded");
    const [claimed] = await queueFor(claimedLine);
    expect(claimed.suggested_account_id).toBeNull();
    expect(claimed.ai_reason).toBe("seeded");
    expect(claimed.claimed_at).not.toBeNull();

    // 4. No duplicate rows and no journal entries from a scan.
    const [{ n }] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM ai_gl_queue WHERE company_id = $1`,
      [t.company.id]
    );
    expect(Number(n)).toBe(3);
    const [{ je }] = await h.sql<{ je: string }>(
      `SELECT count(*)::text AS je FROM journal_entries WHERE company_id = $1 AND source = 'ai_gl'`,
      [t.company.id]
    );
    expect(Number(je)).toBe(0);

    // 5. A third scan changes nothing (the row now has a suggestion).
    const callsBefore = provider.calls;
    await scanAndClassifyTransactions(t.company.id);
    expect(provider.calls).toBe(callsBefore);
  });
});
