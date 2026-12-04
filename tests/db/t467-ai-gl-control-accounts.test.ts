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
  accountName: "Whatever",
  accountCode: undefined as string | undefined,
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
                      accountName: provider.accountName,
                      accountCode: provider.accountCode,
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
    `SELECT suggested_account_id, ai_confidence::float8 AS ai_confidence, journal_entry_id, ai_reason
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

  it("[T-467] (d) a model answer naming 1070 Inventory is not remapped by the name fallback", async () => {
    const { t, gl, bankId } = await setup("T467D");
    const line = await bankLine(t, "T-467 STOCK PURCHASE", bankId, gl.id, -300);
    provider.accountId = "not-a-uuid";
    provider.accountCode = "1070";
    provider.accountName = "Inventory";
    try {
      await scan(t);
    } finally {
      provider.accountCode = undefined;
      provider.accountName = "Whatever";
    }
    const [row] = await queueFor(line);
    expect(row.suggested_account_id).toBeNull();
    expect(row.ai_confidence).toBeLessThanOrEqual(0.3);
    await draft(t);
    const [after] = await queueFor(line);
    expect(after.journal_entry_id).toBeNull();
  });

  it("[T-467] (e) a control-account rule does not hide a later valid rule", async () => {
    const { t, gl, bankId, ar, expense } = await setup("T467E");
    const line = await bankLine(t, "T-467 TWO RULES SHOP", bankId, gl.id, -40);
    for (const acct of [ar.id, expense.id]) {
      await h.sql(
        `INSERT INTO ai_company_rules
           (company_id, merchant_pattern, account_id, times_applied, times_accepted, confidence, is_active)
         VALUES ($1, 'two rules shop', $2, 10, 10, 0.95, true)`,
        [t.company.id, acct]
      );
    }
    const callsBefore = provider.calls;
    const res = await scan(t);
    expect(res.ruleMatched).toBe(1);
    expect(provider.calls).toBe(callsBefore);
    const [row] = await queueFor(line);
    expect(row.suggested_account_id).toBe(expense.id);
  });

  it("[T-478] (g) control id with a non-control code is still dropped", async () => {
    const { t, gl, bankId } = await setup("T478G");
    const inv = await accountByCode(t, "1070");
    const line = await bankLine(t, "T-478 MIXED ID CODE", bankId, gl.id, -300);
    provider.accountId = inv.id;
    // A non-control code that sorts before 1070, so the first-match lookup of the old code hit it first.
    provider.accountCode = String(gl.code);
    try {
      await scan(t);
    } finally {
      provider.accountCode = undefined;
    }
    const [row] = await queueFor(line);
    expect(row.suggested_account_id).toBeNull();
    expect(row.ai_confidence).toBeLessThanOrEqual(0.3);
  });

  it("[T-478] (h) a partial control-account name is dropped, not remapped by the fuzzy match", async () => {
    const { t, gl, bankId } = await setup("T478H");
    // A child of 1070 is a control account (the parent chain is walked).
    const inv = await accountByCode(t, "1070");
    await h.sql(
      `INSERT INTO accounts (company_id, code, name_en, name_ar, type, parent_id)
       VALUES ($1, '1071', 'Inventory Control', 'Inventory Control', 'asset', $2)`,
      [t.company.id, inv.id]
    );
    const line = await bankLine(t, "T-478 PARTIAL NAME", bankId, gl.id, -200);
    provider.accountId = "not-a-uuid";
    provider.accountName = "Inventory Contr";
    try {
      await scan(t);
    } finally {
      provider.accountName = "Whatever";
    }
    const [row] = await queueFor(line);
    expect(row.suggested_account_id).toBeNull();
    expect(row.ai_confidence).toBeLessThanOrEqual(0.3);
  });

  it("[T-467] (f) autoPostHighConfidence demotes control-account and own-bank rows without drafting", async () => {
    const { t, gl, bankId, ar } = await setup("T467F");
    const lineA = await bankLine(t, "T-467 STUCK AR", bankId, gl.id, -50);
    const lineB = await bankLine(t, "T-467 STUCK BANK", bankId, gl.id, -60);
    for (const [line, acct] of [
      [lineA, ar.id],
      [lineB, gl.id],
    ]) {
      await h.sql(
        `INSERT INTO ai_gl_queue (company_id, bank_transaction_id, description, amount, transaction_date,
                                  suggested_account_id, suggested_category, ai_confidence, ai_reason, status)
         VALUES ($1, $2, 'stuck', 50, '2026-10-05', $3, 'expense', 0.9, 'old', 'pending_review')`,
        [t.company.id, line, acct]
      );
    }
    const res = await draft(t);
    expect(res.posted).toBe(0);
    expect(res.errors).toEqual([]);
    for (const line of [lineA, lineB]) {
      const [row] = await queueFor(line);
      expect(row.suggested_account_id).toBeNull();
      expect(row.ai_confidence).toBeLessThanOrEqual(0.3);
      expect(row.journal_entry_id).toBeNull();
      expect(row.ai_reason).toBe("Suggested account is a control account; review manually");
    }
    const [{ n }] = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1 AND source = 'ai_gl'`,
      [t.company.id]
    );
    expect(Number(n)).toBe(0);
  });
});
