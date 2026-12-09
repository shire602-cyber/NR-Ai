/**
 * T-563: reconciliation statement correctness.
 * (1) an opening-kind entry is not a deposit in transit; (2) FX revaluation lines on a foreign
 * bank GL do not block reconciliation; (3) amount rules reject non-numeric values on the route.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const statement = (t: Tenant, bankId: string, closing: string) =>
  t.as.get(
    `${base(t)}/bank-accounts/${bankId}/reconciliation-statement?periodEnd=2026-10-31&statementClosingBalance=${closing}`
  );

describe("T-563 bank reconciliation statement", () => {
  it("(1) an opening entry is not a deposit in transit", async () => {
    const t = await h.createTenant({ name: "T563a" });
    const ba = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "Main",
      bankName: "ENBD",
      currency: "AED",
    });
    expect(ba.status, ba.text).toBe(201);
    const equity = await accountByCode(t, "3010");
    const opening = await postJournalEntry(t, {
      date: "2026-01-01",
      lines: [
        { accountId: ba.body.glAccountId, debit: 10000 },
        { accountId: equity.id, credit: 10000 },
      ],
    });
    await h.sql(`UPDATE journal_entries SET entry_kind = 'opening' WHERE id = $1`, [opening.id]);
    const receipt = await postJournalEntry(t, {
      date: "2026-10-30",
      lines: [
        { accountId: ba.body.glAccountId, debit: 2000 },
        { accountId: equity.id, credit: 2000 },
      ],
    });
    // Statement closed at 10,000: only the 2,000 receipt is in transit.
    const st = await statement(t, ba.body.id, "10000.00");
    expect(st.status, st.text).toBe(200);
    expect(st.body.glBalanceFils).toBe(1_200_000);
    expect(st.body.depositsInTransit.map((i: { id: string }) => i.id)).toEqual([receipt.id]);
    expect(st.body.differenceFils).toBe(0);
  });

  it("(1b) a reversed opening and its reposted replacement leave no items", async () => {
    const t = await h.createTenant({ name: "T563d" });
    const ba = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "Main",
      bankName: "ENBD",
      currency: "AED",
    });
    expect(ba.status, ba.text).toBe(201);
    const equity = await accountByCode(t, "3010");
    const post = async (amount: number) => {
      const je = await postJournalEntry(t, {
        date: "2026-01-01",
        lines: [
          { accountId: ba.body.glAccountId, debit: amount },
          { accountId: equity.id, credit: amount },
        ],
      });
      await h.sql(`UPDATE journal_entries SET entry_kind = 'opening' WHERE id = $1`, [je.id]);
      return je.id;
    };
    const first = await post(10000);
    const rev = await t.as.post(`/api/journal/${first}/reverse`, {
      reason: "Test reversal",
      date: "2026-01-02",
    });
    expect(rev.status, rev.text).toBe(200);
    await post(12000);
    const st = await statement(t, ba.body.id, "12000.00");
    expect(st.status, st.text).toBe(200);
    expect(st.body.depositsInTransit).toEqual([]);
    expect(st.body.outstandingPayments).toEqual([]);
    expect(st.body.differenceFils).toBe(0);
  });

  it("(2) FX revaluation lines on a foreign bank GL do not block the statement", async () => {
    const t = await h.createTenant({ name: "T563b" });
    const gl = await h.sql<{ id: string }>(
      `INSERT INTO accounts (company_id, code, name_en, type, sub_type, is_active)
       VALUES ($1, '1025', 'USD Current Account', 'asset', 'bank', true) RETURNING id`,
      [t.company.id]
    );
    const ba = await h.sql<{ id: string }>(
      `INSERT INTO bank_accounts (company_id, name_en, bank_name, currency, gl_account_id)
       VALUES ($1, 'USD Current', 'FAB', 'USD', $2) RETURNING id`,
      [t.company.id, gl[0].id]
    );
    const equity = await accountByCode(t, "3010");
    const real = await postJournalEntry(t, {
      date: "2026-10-01",
      lines: [
        { accountId: gl[0].id, debit: 3650 },
        { accountId: equity.id, credit: 3650 },
      ],
    });
    await h.sql(
      `UPDATE journal_lines SET foreign_currency = 'USD', foreign_debit = 1000
        WHERE entry_id = $1 AND account_id = $2`,
      [real.id, gl[0].id]
    );
    const reval = await postJournalEntry(t, {
      date: "2026-10-15",
      lines: [
        { accountId: gl[0].id, debit: 50 },
        { accountId: equity.id, credit: 50 },
      ],
    });
    await h.sql(`UPDATE journal_entries SET source = 'fx_revaluation' WHERE id = $1`, [reval.id]);

    const st = await statement(t, ba[0].id, "1000.00");
    expect(st.status, st.text).toBe(200);
    expect(st.body.glBalanceFils).toBe(100_000);
    const ids = st.body.depositsInTransit.map((i: { id: string }) => i.id);
    expect(ids).toEqual([real.id]);
    expect(ids).not.toContain(reval.id);

    // A genuinely untagged non-reval line still refuses.
    await postJournalEntry(t, {
      date: "2026-10-20",
      lines: [
        { accountId: gl[0].id, debit: 10 },
        { accountId: equity.id, credit: 10 },
      ],
    });
    const refused = await statement(t, ba[0].id, "1000.00");
    expect(refused.status).toBe(409);
  });

  it("(3) an amount rule with a non-numeric value is rejected on create and update", async () => {
    const t = await h.createTenant({ name: "T563c" });
    const expense = await accountByCode(t, "5000");
    const body = {
      name: "Amt",
      matchType: "exact",
      matchValue: "abc",
      accountId: expense.id,
      vatTreatment: "none",
    };
    const bad = await t.as.post(`${base(t)}/reconciliation-rules`, {
      ...body,
      matchField: "amount",
    });
    expect(bad.status, bad.text).toBe(400);

    const ok = await t.as.post(`${base(t)}/reconciliation-rules`, {
      ...body,
      matchValue: "carrefour",
    });
    expect(ok.status, ok.text).toBe(201);
    // Switching the field to amount with the existing text value is refused.
    const upd = await t.as.put(`/api/reconciliation-rules/${ok.body.id}`, { matchField: "amount" });
    expect(upd.status, upd.text).toBe(400);
    const fine = await t.as.put(`/api/reconciliation-rules/${ok.body.id}`, {
      matchField: "amount",
      matchValue: "100.50",
    });
    expect(fine.status, fine.text).toBe(200);
  });
});
