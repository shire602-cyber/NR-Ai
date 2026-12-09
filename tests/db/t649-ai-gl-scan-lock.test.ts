/**
 * T-649: the route scan and the scheduler can scan one company at once. Each saw "no queue row"
 * and inserted, so a bank line got two ai_gl_queue rows. The insert now runs under a per-company
 * advisory lock and re-checks for a row inside it. The scan writes ai_gl_queue only; it never
 * touches the journal.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness } from "./harness";

// No OpenAI key: every new line is stored with zero confidence through the guarded insert.
delete process.env.OPENAI_API_KEY;

const h = useHarness();

async function setup() {
  const t = await h.createTenant({ name: "T649Scan" });
  const gl = await accountByCode(t, "1020");
  const [bank] = await h.sql<{ id: string }>(
    `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
     VALUES ($1, 'T649 bank', 'Other', 'AED', $2) RETURNING id`,
    [t.company.id, gl.id]
  );
  for (let i = 0; i < 4; i++) {
    await h.sql(
      `INSERT INTO bank_transactions
         (company_id, bank_statement_account_id, bank_account_id, transaction_date, description, amount)
       VALUES ($1, $2, $3, '2026-10-05', $4, -60)`,
      [t.company.id, bank.id, gl.id, `T-649 line ${i}`]
    );
  }
  return t;
}

async function scan(companyId: string) {
  const { scanAndClassifyTransactions } =
    await import("../../server/services/autonomous-gl.service");
  return scanAndClassifyTransactions(companyId);
}

async function duplicates(companyId: string) {
  return h.sql<{ bank_transaction_id: string; n: string }>(
    `SELECT bank_transaction_id, count(*)::text AS n FROM ai_gl_queue
      WHERE company_id = $1 GROUP BY bank_transaction_id`,
    [companyId]
  );
}

describe("T-649 AI GL scan insert lock", () => {
  it("[T-649] a second sequential scan adds no duplicate rows", async () => {
    const t = await setup();
    await scan(t.company.id);
    await scan(t.company.id);
    const rows = await duplicates(t.company.id);
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.n === "1")).toBe(true);
    const [{ je }] = await h.sql<{ je: string }>(
      `SELECT count(*)::text AS je FROM journal_entries WHERE company_id = $1 AND source = 'ai_gl'`,
      [t.company.id]
    );
    expect(Number(je)).toBe(0);
  });

  it("[T-649] two concurrent scans leave one row per bank line", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await setup();
    await Promise.all([scan(t.company.id), scan(t.company.id)]);
    const rows = await duplicates(t.company.id);
    expect(rows).toHaveLength(4);
    expect(rows.every((r) => r.n === "1")).toBe(true);
  });
});
