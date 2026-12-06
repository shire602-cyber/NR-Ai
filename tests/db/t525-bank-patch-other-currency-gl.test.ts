/**
 * T-525 (follow-up to T-511): a PATCH that moves a bank account onto a GL account whose posted
 * journal lines are in another currency is refused with the same code and reason the relink
 * route uses.
 */
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness } from "./harness";

const h = useHarness();

describe("[T-525] PATCH bank account onto a GL with other-currency postings", () => {
  it("answers 409 BANK_ACCOUNT_GL_CURRENCY_CONFLICT / posted_journal_lines_other_currency", async () => {
    const t = await h.createTenant({ name: "PatchOtherCcy" });
    const base = `/api/companies/${t.company.id}`;
    const gl = await t.as.post(`${base}/accounts`, {
      code: "1091",
      nameEn: "Old cash at bank",
      type: "asset",
      subType: "bank",
    });
    expect(gl.status, gl.text).toBeLessThan(300);
    // Untagged (base-currency AED) posting on that GL.
    await postJournalEntry(t, {
      date: "2026-03-01",
      lines: [
        { accountId: gl.body.id, debit: 500 },
        { code: "4020", credit: 500 },
      ],
    });
    const created = await t.as.post(`${base}/bank-accounts`, {
      nameEn: "USD current",
      bankName: "Emirates NBD",
      currency: "USD",
    });
    expect(created.status, created.text).toBe(201);
    const r = await t.as.patch(`${base}/bank-accounts/${created.body.id}`, {
      glAccountId: gl.body.id,
    });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("BANK_ACCOUNT_GL_CURRENCY_CONFLICT");
    expect(r.body.details.reason).toBe("posted_journal_lines_other_currency");
    const rows = await h.sql<{ gl_account_id: string }>(
      `SELECT gl_account_id FROM bank_accounts WHERE id = $1`,
      [created.body.id]
    );
    expect(rows[0].gl_account_id).toBe(created.body.glAccountId);
  });
});
