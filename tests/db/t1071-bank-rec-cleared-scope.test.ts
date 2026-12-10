/**
 * T-1071 (cleared scope): a manual bank-to-bank transfer entry (Dr bank B / Cr bank A) is matched once per bank
 * account: the A line and the B line may each match it, a second line on the SAME account may not,
 * and a bank account with no line on the entry may not. The reconciliation statement of one bank
 * account must not treat the entry as cleared because the OTHER account's line matched it.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function bank(t: Tenant, name: string) {
  const ba = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: name,
    bankName: "ENBD",
    currency: "AED",
  });
  expect(ba.status, ba.text).toBe(201);
  return { id: ba.body.id as string, gl: ba.body.glAccountId as string };
}

async function line(t: Tenant, bankId: string, desc: string, amount: string, inflow: boolean) {
  const row = inflow ? `2026-10-10,${desc},,${amount}` : `2026-10-10,${desc},${amount},`;
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: bankId,
    csvContent: `Date,Description,Debit,Credit\n${row}`,
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const rows = await h.sql<{ id: string }>(
    `SELECT id FROM bank_transactions WHERE company_id = $1 AND description = $2`,
    [t.company.id, desc]
  );
  return rows[0].id;
}

const statement = (t: Tenant, bankId: string, closing: string) =>
  t.as.get(
    `${base(t)}/bank-accounts/${bankId}/reconciliation-statement?periodEnd=2026-10-31&statementClosingBalance=${closing}`
  );

const matchBody = (entryId: string) => ({ matchedType: "journal", matchedId: entryId });

async function setup(name: string) {
  const t = await h.createTenant({ name });
  const a = await bank(t, "Account A");
  const b = await bank(t, "Account B");
  const c = await bank(t, "Account C");
  const entry = await postJournalEntry(t, {
    date: "2026-10-10",
    lines: [
      { accountId: b.gl, debit: 500 },
      { accountId: a.gl, credit: 500 },
    ],
  });
  return { t, a, b, c, entry };
}

describe("T-1071 reconciliation statement cleared scope", () => {
  it("a match on account A does not clear the entry on account B's statement", async () => {
    const { t, a, b, entry } = await setup("T1071stmt");
    const legA = await line(t, a.id, "LEG A", "500.00", false);
    const r = await t.as.post(`${base(t)}/bank-statements/${legA}/match`, matchBody(entry.id));
    expect(r.status, r.text).toBe(201);
    const st = await statement(t, b.id, "0.00");
    expect(st.status, st.text).toBe(200);
    expect(st.body.depositsInTransit.map((i: { id: string }) => i.id)).toEqual([entry.id]);
    const stA = await statement(t, a.id, "0.00");
    expect(stA.body.outstandingPayments).toEqual([]);
  });
});
