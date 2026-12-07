/**
 * T-668: intake completeness ignores bank lines the user excluded (excluded_at set).
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

describe("[T-668] intake completeness skips excluded bank lines", () => {
  it("only the non-excluded line is loaded and counted as a gap, scoped to the company", async () => {
    const { storage } = await import("../../server/storage");
    const { computeCompletenessGaps } = await import("../../server/services/intake-completeness");
    const t = await h.createTenant({ name: "T668" });
    const other = await h.createTenant({ name: "T668Other" });
    const [gl] = await h.sql<{ id: string }>(
      "SELECT id FROM accounts WHERE company_id = $1 LIMIT 1",
      [t.company.id]
    );
    const insert = async (companyId: string, glId: string, desc: string, excluded: boolean) =>
      h.sql(
        `INSERT INTO bank_transactions
           (company_id, bank_account_id, transaction_date, description, amount, excluded_at)
         VALUES ($1, $2, '2026-02-10', $3, -100, ${excluded ? "now()" : "NULL"})`,
        [companyId, glId, desc]
      );
    await insert(t.company.id, gl.id, "NORMAL", false);
    await insert(t.company.id, gl.id, "EXCLUDED", true);
    const [ogl] = await h.sql<{ id: string }>(
      "SELECT id FROM accounts WHERE company_id = $1 LIMIT 1",
      [other.company.id]
    );
    await insert(other.company.id, ogl.id, "OTHER TENANT", false);

    const rows = await storage.getIncludedBankTransactionsByCompanyId(t.company.id);
    expect(rows.map((r) => r.description)).toEqual(["NORMAL"]);

    const r = computeCompletenessGaps({
      lines: rows.map((x) => ({
        id: x.id,
        transactionDate: x.transactionDate,
        amount: Number(x.amount),
        description: x.description,
        matchStatus: "unmatched" as const,
      })),
      periodStart: new Date("2026-01-01T00:00:00Z"),
      periodEnd: new Date("2026-03-31T23:59:59Z"),
    });
    expect(r.gaps).toHaveLength(1);
    expect(r.gaps[0].description).toBe("NORMAL");
    expect(r.summary.totalLines).toBe(1);
  });
});
