/**
 * T-546: the bank account's "Statement opening balance" is metadata, not a ledger opening. The
 * reconciliation statement carries a non-blocking BANK_OPENING_NOT_IN_LEDGER warning when it is
 * non-zero and the linked GL account has no live opening-kind line. Sign-off rules are unchanged.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function bank(t: Tenant, name: string, over: Record<string, unknown> = {}) {
  const r = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: name,
    bankName: "Emirates NBD",
    currency: "AED",
    ...over,
  });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; glAccountId: string };
}

const statement = (t: Tenant, bankId: string, closing: string) =>
  t.as.get(
    `${base(t)}/bank-accounts/${bankId}/reconciliation-statement?periodEnd=2026-10-31&statementClosingBalance=${closing}`
  );

/** A posted 1,000.00 opening entry on the bank GL against 3040, flagged entry_kind = 'opening'. */
async function openingJournal(t: Tenant, glAccountId: string): Promise<string> {
  const equity = await accountByCode(t, "3040");
  const je = await postJournalEntry(t, {
    date: "2026-09-30",
    description: "Opening balances",
    lines: [
      { accountId: glAccountId, debit: 1000 },
      { accountId: equity.id, credit: 1000 },
    ],
  });
  await h.sql(`UPDATE journal_entries SET entry_kind = 'opening' WHERE id = $1`, [je.id]);
  return je.id;
}

describe("T-546 bank opening balance warning", () => {
  it("(a) warns when the statement opening is not in the ledger, and sign-off is unaffected", async () => {
    const t = await h.createTenant({ name: "T546a" });
    const ba = await bank(t, "Main", { openingBalance: "1000.00" });

    const st = await statement(t, ba.id, "0.00");
    expect(st.status, st.text).toBe(200);
    expect(st.body.warnings).toEqual([
      { code: "BANK_OPENING_NOT_IN_LEDGER", amount: "1000.00", currency: "AED" },
    ]);
    expect(st.body.differenceFils).toBe(0);
    expect(st.body.glBalanceFils).toBe(0);

    // A zero-difference sign-off still succeeds and the draft journal count is unchanged.
    const before = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1`,
      [t.company.id]
    );
    const rec = await t.as.post(`${base(t)}/bank-accounts/${ba.id}/reconciliations`, {
      periodEnd: "2026-10-31",
      statementClosingBalance: "0.00",
    });
    expect(rec.status, rec.text).toBe(201);
    const signed = await t.as.post(`${base(t)}/bank-reconciliations/${rec.body.id}/sign-off`, {});
    expect(signed.status, signed.text).toBe(200);
    expect(signed.body.status).toBe("signed_off");
    const after = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1`,
      [t.company.id]
    );
    expect(after[0].n).toBe(before[0].n);

    // The 422 for a real difference carries the warning in its details.
    const wrong = await t.as.post(`${base(t)}/bank-accounts/${ba.id}/reconciliations`, {
      periodEnd: "2026-10-31",
      statementClosingBalance: "1000.00",
    });
    expect(wrong.status, wrong.text).toBe(201);
    const refused = await t.as.post(
      `${base(t)}/bank-reconciliations/${wrong.body.id}/sign-off`,
      {}
    );
    expect(refused.status).toBe(422);
    expect(refused.body.code).toBe("RECONCILIATION_DIFFERENCE");
    expect(refused.body.details.warnings).toEqual([
      { code: "BANK_OPENING_NOT_IN_LEDGER", amount: "1000.00", currency: "AED" },
    ]);
  });

  it("(b) no warning once an opening journal sits on the bank GL", async () => {
    const t = await h.createTenant({ name: "T546b" });
    const ba = await bank(t, "Main", { openingBalance: "1000.00" });
    await openingJournal(t, ba.glAccountId);
    const st = await statement(t, ba.id, "1000.00");
    expect(st.status, st.text).toBe(200);
    expect(st.body.warnings).toEqual([]);
    expect(st.body.glBalanceFils).toBe(100000);
  });

  it("(b2) a reversed opening journal no longer counts", async () => {
    const t = await h.createTenant({ name: "T546b2" });
    const ba = await bank(t, "Main", { openingBalance: "1000.00" });
    const id = await openingJournal(t, ba.glAccountId);
    const rev = await t.as.post(`${base(t)}/journal/${id}/reverse`, {
      reason: "Test reversal",
      date: "2026-10-01",
    });
    if (rev.status >= 300) {
      // Fall back to the ledger's own marker so the live-entry filter is still exercised.
      await h.sql(
        `UPDATE journal_entries SET reversed_by_entry_id = id, reversal_kind = 'voided' WHERE id = $1`,
        [id]
      );
    }
    const st = await statement(t, ba.id, "0.00");
    expect(st.status, st.text).toBe(200);
    expect(st.body.warnings).toHaveLength(1);
  });

  it("(c) no warning when the statement opening balance is zero", async () => {
    const t = await h.createTenant({ name: "T546c" });
    const ba = await bank(t, "Main");
    const st = await statement(t, ba.id, "0.00");
    expect(st.status, st.text).toBe(200);
    expect(st.body.warnings).toEqual([]);
  });

  it("(d) a foreign-currency account reports its own currency and ignores another account's opening", async () => {
    const t = await h.createTenant({ name: "T546d" });
    const aed = await bank(t, "AED main", { openingBalance: "1000.00" });
    const gl = await h.sql<{ id: string }>(
      `INSERT INTO accounts (company_id, code, name_en, type, sub_type, is_active)
       VALUES ($1, '1025', 'USD Current Account', 'asset', 'bank', true) RETURNING id`,
      [t.company.id]
    );
    const usd = await h.sql<{ id: string }>(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id, opening_balance)
       VALUES ($1, 'USD Current', 'FAB', 'USD', $2, 500) RETURNING id`,
      [t.company.id, gl[0].id]
    );
    // The opening journal is on the AED account's GL only.
    await openingJournal(t, aed.glAccountId);

    const aedSt = await statement(t, aed.id, "1000.00");
    expect(aedSt.status, aedSt.text).toBe(200);
    expect(aedSt.body.warnings).toEqual([]);

    const usdSt = await statement(t, usd[0].id, "0.00");
    expect(usdSt.status, usdSt.text).toBe(200);
    expect(usdSt.body.currency).toBe("USD");
    expect(usdSt.body.warnings).toEqual([
      { code: "BANK_OPENING_NOT_IN_LEDGER", amount: "500.00", currency: "USD" },
    ]);
    expect(usdSt.body.glBalanceFils).toBe(0);
  });
});
