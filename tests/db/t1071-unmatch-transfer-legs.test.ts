/**
 * T-1071: line A creates a bank transfer entry and line B matches it as the second leg. Unmatching
 * A would reverse the entry under B, so it is refused until B is unmatched first.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function bank(t: Tenant, name: string) {
  const ba = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: name,
    bankName: "ENBD",
    currency: "AED",
  });
  expect(ba.status, ba.text).toBe(201);
  return { id: ba.body.id as string };
}

async function line(t: Tenant, bankId: string, desc: string, inflow: boolean) {
  const row = inflow ? `2026-10-10,${desc},,500.00` : `2026-10-10,${desc},500.00,`;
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

async function setup(name: string) {
  const t = await h.createTenant({ name });
  const a = await bank(t, "A");
  const b = await bank(t, "B");
  const legA = await line(t, a.id, "LEG A", false);
  const legB = await line(t, b.id, "LEG B", true);
  const created = await t.as.post(`${base(t)}/bank-statements/${legA}/match`, {
    matchedType: "transfer",
    matchedId: b.id,
  });
  expect(created.status, created.text).toBe(201);
  const entryId = created.body.journalEntryIds[0] as string;
  const second = await t.as.post(`${base(t)}/bank-statements/${legB}/match`, {
    matchedType: "journal",
    matchedId: entryId,
  });
  expect(second.status, second.text).toBe(201);
  return { t, legA, legB, entryId };
}

const unmatch = (t: Tenant, id: string) =>
  t.as.delete(`${base(t)}/bank-statements/${id}/match`, {});
const entryStatus = async (id: string) =>
  (
    await h.sql<{ status: string; reversed_by_entry_id: string | null }>(
      `SELECT status, reversed_by_entry_id FROM journal_entries WHERE id = $1`,
      [id]
    )
  )[0];

describe("T-1071 unmatching a transfer whose other leg is matched", () => {
  it("refuses to unmatch the creating line first, and leaves the entry and both matches alone", async () => {
    const { t, legA, legB, entryId } = await setup("T1071unA");
    const r = await unmatch(t, legA);
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("UNMATCH_OTHER_LEG_MATCHED");
    expect((await entryStatus(entryId)).reversed_by_entry_id).toBeNull();
    const active = await h.sql(
      `SELECT 1 FROM bank_transaction_matches WHERE journal_entry_id = $1 AND status = 'active'`,
      [entryId]
    );
    expect(active).toHaveLength(2);
    void legB;
  });

  it("unmatching the second leg first works, then the creating line reverses the entry", async () => {
    const { t, legA, legB, entryId } = await setup("T1071unB");
    const b = await unmatch(t, legB);
    expect(b.status, b.text).toBe(200);
    expect((await entryStatus(entryId)).reversed_by_entry_id).toBeNull();
    const a = await unmatch(t, legA);
    expect(a.status, a.text).toBe(200);
    expect((await entryStatus(entryId)).reversed_by_entry_id).not.toBeNull();
  });
});
