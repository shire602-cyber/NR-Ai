/**
 * T-1071: a manual bank-to-bank transfer entry (Dr bank B / Cr bank A) is matched once per bank
 * account: the A line and the B line may each match it, a second line on the SAME account may not,
 * and a bank account with no line on the entry may not. The reconciliation statement of one bank
 * account must not treat the entry as cleared because the OTHER account's line matched it.
 */
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness, type Tenant } from "./harness";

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

describe("T-1071 bank transfer legs", () => {
  it("each bank account's line can match the entry once; same account twice and a stranger are refused", async () => {
    const { t, a, b, c, entry } = await setup("T1071legs");
    const legA = await line(t, a.id, "LEG A", "500.00", false);
    const legA2 = await line(t, a.id, "LEG A TWO", "500.00", false);
    const legB = await line(t, b.id, "LEG B", "500.00", true);
    const legC = await line(t, c.id, "LEG C", "500.00", true);

    const first = await t.as.post(`${base(t)}/bank-statements/${legA}/match`, matchBody(entry.id));
    expect(first.status, first.text).toBe(201);
    const sameAccount = await t.as.post(
      `${base(t)}/bank-statements/${legA2}/match`,
      matchBody(entry.id)
    );
    expect(sameAccount.status).toBe(409);
    const stranger = await t.as.post(
      `${base(t)}/bank-statements/${legC}/match`,
      matchBody(entry.id)
    );
    expect(stranger.status).toBe(422);
    const second = await t.as.post(`${base(t)}/bank-statements/${legB}/match`, matchBody(entry.id));
    expect(second.status, second.text).toBe(201);

    const active = await h.sql(
      `SELECT 1 FROM bank_transaction_matches WHERE journal_entry_id = $1 AND status = 'active'`,
      [entry.id]
    );
    expect(active).toHaveLength(2);
    const st = await statement(t, b.id, "0.00");
    expect(st.body.depositsInTransit).toEqual([]);
  });

  it("two bank accounts sharing one GL account cannot both match one ledger line", async () => {
    const t = await h.createTenant({ name: "T1071sharedgl" });
    const a = await bank(t, "Shared A");
    const b = await bank(t, "Shared B");
    await h.sql(`UPDATE bank_accounts SET gl_account_id = $1 WHERE id = $2`, [a.gl, b.id]);
    const other = await bank(t, "Other");
    const entry = await postJournalEntry(t, {
      date: "2026-10-10",
      lines: [
        { accountId: a.gl, debit: 100 },
        { accountId: other.gl, credit: 100 },
      ],
    });
    const l1 = await line(t, a.id, "SHARED ONE", "100.00", true);
    const l2 = await line(t, b.id, "SHARED TWO", "100.00", true);
    const first = await t.as.post(`${base(t)}/bank-statements/${l1}/match`, matchBody(entry.id));
    expect(first.status, first.text).toBe(201);
    const second = await t.as.post(`${base(t)}/bank-statements/${l2}/match`, matchBody(entry.id));
    expect(second.status, second.text).toBe(409);
  });
});
