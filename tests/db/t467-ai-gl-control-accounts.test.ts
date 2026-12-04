/**
 * T-467: control accounts (A/R 1040 and the like) never reach the AI GL prompt, a model answer or a
 * company rule naming one is not used, and a normal expense suggestion still drafts. The scan
 * writes ai_gl_queue only; the kernel refuses control accounts for source ai_gl.
 */
import { describe, expect, it, vi } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

process.env.OPENAI_API_KEY = "sk-test-t467";

const provider = vi.hoisted(() => ({
  accountId: "",
  prompts: [] as string[],
  calls: 0,
}));

vi.mock("../../server/services/ai/openai-client", async () => {
  const actual = await vi.importActual<any>("../../server/services/ai/openai-client");
  return {
    ...actual,
    createOpenAI: () => ({
      chat: {
        completions: {
          create: async (args: { messages: { content: string }[] }) => {
            provider.calls++;
            provider.prompts.push(args.messages[0].content);
            return {
              choices: [
                {
                  message: {
                    content: JSON.stringify({
                      accountId: provider.accountId,
                      accountName: "Whatever",
                      category: "income",
                      confidence: 0.95,
                      reason: "Looks right",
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
     VALUES ($1, 'T467 bank', 'Other', 'AED', $2) RETURNING id`,
    [t.company.id, gl.id]
  );
  return {
    t,
    gl,
    bankId: bank.id,
    ar: await accountByCode(t, "1040"),
    expense: await accountByCode(t, "5000"),
  };
}

async function bankLine(t: Tenant, description: string, bankId: string, glId: string, amt: number) {
  const [line] = await h.sql<{ id: string }>(
    `INSERT INTO bank_transactions
       (company_id, bank_statement_account_id, bank_account_id, transaction_date, description, amount)
     VALUES ($1, $2, $3, '2026-10-05', $4, $5) RETURNING id`,
    [t.company.id, bankId, glId, description, amt]
  );
  return line.id;
}

async function queueFor(lineId: string) {
  return h.sql<any>(
    `SELECT suggested_account_id, ai_confidence::float8 AS ai_confidence, journal_entry_id
       FROM ai_gl_queue WHERE bank_transaction_id = $1`,
    [lineId]
  );
}

async function scan(t: Tenant) {
  const { scanAndClassifyTransactions } =
    await import("../../server/services/autonomous-gl.service");
  return scanAndClassifyTransactions(t.company.id);
}

async function draft(t: Tenant) {
  const { autoPostHighConfidence } = await import("../../server/services/autonomous-gl.service");
  return autoPostHighConfidence(t.company.id);
}

describe("T-467 AI GL keeps control accounts out of suggestions", () => {
  it("[T-467] (a) a deposit the model maps to 1040 is stored with no account and not drafted", async () => {
    const { t, gl, bankId, ar } = await setup("T467A");
    const line = await bankLine(t, "T-467 CUSTOMER DEPOSIT", bankId, gl.id, 500);
    provider.accountId = ar.id;
    provider.prompts.length = 0;
    await scan(t);
    // The prompt chart never lists the control account.
    expect(provider.prompts.length).toBeGreaterThan(0);
    expect(provider.prompts[0]).not.toMatch(/^- 1040 \|/m);
    expect(provider.prompts[0]).toMatch(/^- 5000 \|/m);
    const [row] = await queueFor(line);
    expect(row.suggested_account_id).toBeNull();
    expect(row.ai_confidence).toBeLessThanOrEqual(0.3);
    await draft(t);
    const [after] = await queueFor(line);
    expect(after.journal_entry_id).toBeNull();
  });

  it("[T-467] (b) a rule pointing at 1040 is not used", async () => {
    const { t, gl, bankId, ar, expense } = await setup("T467B");
    const line = await bankLine(t, "T-467 RULE MERCHANT", bankId, gl.id, -80);
    await h.sql(
      `INSERT INTO ai_company_rules
         (company_id, merchant_pattern, account_id, times_applied, times_accepted, confidence, is_active)
       VALUES ($1, 'rule merchant', $2, 10, 10, 0.95, true)`,
      [t.company.id, ar.id]
    );
    provider.accountId = expense.id;
    const callsBefore = provider.calls;
    const res = await scan(t);
    expect(res.ruleMatched).toBe(0);
    expect(provider.calls).toBe(callsBefore + 1);
    const [row] = await queueFor(line);
    expect(row.suggested_account_id).toBe(expense.id);
    const [rule] = await h.sql<{ times_applied: number }>(
      `SELECT times_applied FROM ai_company_rules WHERE company_id = $1`,
      [t.company.id]
    );
    expect(Number(rule.times_applied)).toBe(10);
  });

  it("[T-467] (c) a normal expense suggestion still drafts", async () => {
    const { t, gl, bankId, expense } = await setup("T467C");
    const line = await bankLine(t, "T-467 OFFICE SUPPLIES", bankId, gl.id, -60);
    provider.accountId = expense.id;
    const res = await scan(t);
    expect(res.aiClassified).toBe(1);
    const [row] = await queueFor(line);
    expect(row.suggested_account_id).toBe(expense.id);
    await draft(t);
    const [after] = await queueFor(line);
    expect(after.journal_entry_id).not.toBeNull();
  });
});
