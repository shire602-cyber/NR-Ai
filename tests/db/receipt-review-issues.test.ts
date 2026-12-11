/**
 * Receipts held for review keep the reasons they were held (receipts.review_issues, migration 0161).
 * The autopilot saves the extraction issues; the receipts API returns them; a reviewer editing the
 * receipt does not erase them; another tenant cannot read them.
 */
import { describe, expect, it } from "vitest";
import { runAutopilot } from "../../server/services/receipt-autopilot.service";
import { useHarness } from "./harness";

const h = useHarness();

const issues = [
  {
    code: "VAT_DERIVED",
    severity: "warning" as const,
    message: "VAT was calculated, not printed.",
  },
  { code: "AMOUNT_MISMATCH", severity: "warning" as const, message: "Amounts do not add up." },
];

describe("receipt review issues", () => {
  it("saves the issues for a held receipt, returns them from the API and keeps them after an edit", async () => {
    const t = await h.createTenant();
    const other = await h.createSecondTenant();

    const result = await runAutopilot(t.company.id, t.user.id, {
      merchant: "Gulf Supplies",
      amount: 100,
      vatAmount: 5,
      total: 105,
      currency: "AED",
      date: "2026-01-15",
      needsReview: true,
      reviewIssues: issues,
    });
    expect(result.queuedForReview).toBe(true);

    const rows = await h.sql<{ review_issues: Array<{ code: string }> | null }>(
      "SELECT review_issues FROM receipts WHERE id = $1",
      [result.receiptId]
    );
    const saved = rows[0].review_issues ?? [];
    // The autopilot also records VAT with no usable supplier TRN, which the extraction did not flag.
    expect(saved.map((i) => i.code)).toEqual(["VAT_DERIVED", "AMOUNT_MISMATCH", "VAT_NO_TRN"]);

    const list = await t.as.get(`/api/companies/${t.company.id}/receipts`);
    expect(list.status).toBe(200);
    const row = (list.body as Array<{ id: string; reviewIssues?: Array<{ code: string }> }>).find(
      (r) => r.id === result.receiptId
    );
    expect(row?.reviewIssues?.map((i) => i.code)).toContain("VAT_DERIVED");

    const edit = await t.as.patch(`/api/companies/${t.company.id}/receipts/${result.receiptId}`, {
      merchant: "Gulf Supplies LLC",
    });
    expect(edit.status).toBe(200);
    const after = await h.sql<{ n: number }>(
      "SELECT jsonb_array_length(review_issues)::int AS n FROM receipts WHERE id = $1",
      [result.receiptId]
    );
    expect(after[0].n).toBe(3);

    const cross = await other.as.get(`/api/companies/${t.company.id}/receipts`);
    expect([403, 404]).toContain(cross.status);
  });

  it("leaves review_issues null for a clean receipt", async () => {
    const t = await h.createTenant();
    const result = await runAutopilot(t.company.id, t.user.id, {
      merchant: "Corner Shop",
      amount: 20,
      vatAmount: 0,
      total: 20,
      currency: "AED",
      date: "2026-01-15",
    });
    const rows = await h.sql<{ review_issues: unknown }>(
      "SELECT review_issues FROM receipts WHERE id = $1",
      [result.receiptId]
    );
    expect(rows[0].review_issues).toBeNull();
  });
});
