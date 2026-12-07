process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || "8";

/**
 * T-627: two bank lines for the same amount racing to match ONE journal entry. Applying a match
 * locks the bank line, then the target journal entry (FOR UPDATE), and re-checks "already taken"
 * inside that transaction, so exactly one wins and the other gets 409 ENTRY_ALREADY_MATCHED.
 * The race needs real Postgres (skipped under PGlite, pool max 1); the sequential case runs
 * everywhere and pins the same error code.
 */
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function setup() {
  const t = await h.createTenant({ name: "T627" });
  const acct = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "Main current",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(acct.status, acct.text).toBe(201);
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: acct.body.id,
    csvContent: [
      "Date,Description,Debit,Credit",
      "2026-10-18,RACE LINE ONE,500.00,",
      "2026-10-18,RACE LINE TWO,500.00,",
    ].join("\n"),
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const lines = await h.sql<{ id: string }>(
    `SELECT id FROM bank_transactions WHERE company_id = $1 ORDER BY description`,
    [t.company.id]
  );
  expect(lines).toHaveLength(2);
  const entry = await postJournalEntry(t, {
    date: "2026-10-18",
    lines: [
      { accountId: acct.body.glAccountId as string, credit: 500 },
      { code: "5100", debit: 500 },
    ],
  });
  return { t, ids: lines.map((l) => l.id), entryId: entry.id };
}

const matchBody = (entryId: string) => ({ matchedType: "journal", matchedId: entryId });
const live = (entryId: string) =>
  h.sql<{ id: string }>(
    `SELECT id FROM bank_transaction_matches WHERE journal_entry_id = $1
        AND status IN ('active','pending')`,
    [entryId]
  );

describe("T-627 one journal entry, one bank line", () => {
  it("a second line is refused with ENTRY_ALREADY_MATCHED after the first matched", async () => {
    const { t, ids, entryId } = await setup();
    const a = await t.as.post(`${base(t)}/bank-statements/${ids[0]}/match`, matchBody(entryId));
    expect(a.status, a.text).toBe(201);
    const b = await t.as.post(`${base(t)}/bank-statements/${ids[1]}/match`, matchBody(entryId));
    expect(b.status, b.text).toBe(409);
    expect(b.body.code).toBe("ENTRY_ALREADY_MATCHED");
    expect(await live(entryId)).toHaveLength(1);
  });

  it("two lines racing for one entry: exactly one wins, the other gets 409", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const { t, ids, entryId } = await setup();
    const results = await Promise.all(
      ids.map((id) => t.as.post(`${base(t)}/bank-statements/${id}/match`, matchBody(entryId)))
    );
    const summary = results.map((r) => `${r.status} ${r.text}`).join(" | ");
    const winners = results.filter((r) => r.status === 201);
    const refused = results.filter((r) => r.status === 409);
    expect(winners, summary).toHaveLength(1);
    expect(refused, summary).toHaveLength(1);
    expect(refused[0].body.code).toBe("ENTRY_ALREADY_MATCHED");
    expect(await live(entryId)).toHaveLength(1);
    const reconciled = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM bank_transactions WHERE company_id = $1 AND is_reconciled`,
      [t.company.id]
    );
    expect(Number(reconciled[0].n)).toBe(1);
  });
});
