/**
 * T-136: follow-ups to T-120 (bank match candidate pool). Direction handling, same-account
 * debit/credit netting, which entries are offered (reversed match row yes; reversed and reversal
 * entries no), a stable order, and no bind-parameter ceiling on the statement amounts.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function bankAccount(t: Tenant, nameEn: string) {
  const r = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn,
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; glAccountId: string; glAccount: { code: string } };
}

async function importCsv(t: Tenant, bankAccountId: string, rows: string[]) {
  const r = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId,
    csvContent: ["Date,Description,Debit,Credit", ...rows].join("\n"),
    acknowledgeAmbiguity: true,
  });
  expect(r.status, r.text).toBe(201);
}

async function setup(name: string) {
  const t = await h.createTenant({ name });
  const bank = await bankAccount(t, `${name} current`);
  const [expense] = await h.sql<{ code: string }>(
    `SELECT code FROM accounts WHERE company_id = $1 AND type = 'expense' ORDER BY code LIMIT 1`,
    [t.company.id]
  );
  const gl = (await accountByCode(t, bank.glAccount.code)).id;
  const put = (
    date: string,
    desc: string,
    lines: Array<{ side: "bank" | "offset"; debit?: number; credit?: number }>
  ) =>
    postJournalEntry(t, {
      date,
      description: desc,
      lines: lines.map((l) => ({
        code: l.side === "bank" ? bank.glAccount.code : expense.code,
        debit: l.debit,
        credit: l.credit,
      })),
    });
  /** Dr bank / Cr offset (an inflow on the bank GL). */
  const inflow = (date: string, desc: string, amt: number) =>
    put(date, desc, [
      { side: "bank", debit: amt },
      { side: "offset", credit: amt },
    ]);
  /** Dr offset / Cr bank (an outflow on the bank GL). */
  const outflow = (date: string, desc: string, amt: number) =>
    put(date, desc, [
      { side: "offset", debit: amt },
      { side: "bank", credit: amt },
    ]);
  return { t, bank, gl, put, inflow, outflow };
}

describe("T-136 bank match candidate query", () => {
  it("offers entries by direction only: outflows never match inflows and vice versa", async () => {
    const { t, bank, gl, inflow, outflow } = await setup("Direction");
    const inA = await inflow("2026-10-05", "Receipt 400", 400);
    const outA = await outflow("2026-10-05", "Payment 400", 400);
    const outB = await outflow("2026-10-05", "Payment 300", 300);
    const inB = await inflow("2026-10-05", "Receipt 300", 300);

    // Pool: both directions are fetched with their sign; the matcher chooses by sign.
    const { storage } = await import("../../server/storage");
    const pool = await storage.getBankCashCandidateEntries(t.company.id, [gl], [40000, 30000]);
    const net = new Map(pool.map((r) => [r.entryId, r.netFils]));
    expect(net.get(inA.id)).toBe(40000);
    expect(net.get(outA.id)).toBe(-40000);
    expect(net.get(outB.id)).toBe(-30000);
    expect(net.get(inB.id)).toBe(30000);

    // Statement: an inflow of 400 and an outflow of 300 (Debit column = money out).
    await importCsv(t, bank.id, [
      "2026-10-06,IN FOUR HUNDRED,,400.00",
      "2026-10-06,OUT THREE HUNDRED,300.00,",
    ]);
    const { autoReconcileTransactions } =
      await import("../../server/services/auto-reconcile.service");
    const result = await autoReconcileTransactions(t.company.id);
    const byDesc = new Map(result.matches.map((m) => [m.bankDescription, m]));
    // The inflow takes the debit entry (not the same-amount outflow); the outflow the credit entry.
    expect(byDesc.get("IN FOUR HUNDRED")?.matchedId).toBe(inA.id);
    expect(byDesc.get("OUT THREE HUNDRED")?.matchedId).toBe(outB.id);
    const offered = result.matches.map((m) => m.matchedId);
    expect(offered).not.toContain(outA.id);
    expect(offered).not.toContain(inB.id);
  });

  it("nets a debit and a credit on the same bank GL inside one entry", async () => {
    const { t, gl, put } = await setup("SameGl");
    // Dr bank 600, Cr bank 200, Cr offset 400: net +400 on the bank GL.
    const mixed = await put("2026-10-05", "Mixed", [
      { side: "bank", debit: 600 },
      { side: "bank", credit: 200 },
      { side: "offset", credit: 400 },
    ]);
    const { storage } = await import("../../server/storage");
    const pool = await storage.getBankCashCandidateEntries(
      t.company.id,
      [gl],
      [40000, 60000, 20000]
    );
    // One row for the entry, at its net; the gross 600 / 200 legs are never offered.
    expect(pool.filter((r) => r.entryId === mixed.id)).toHaveLength(1);
    expect(pool.find((r) => r.entryId === mixed.id)?.netFils).toBe(40000);
    expect(await storage.getBankCashCandidateEntries(t.company.id, [gl], [60000, 20000])).toEqual(
      []
    );
  });

  it("offers an entry whose only match row is reversed, not one with an active match", async () => {
    const { t, bank, gl, inflow } = await setup("Reversed match");
    const free = await inflow("2026-10-05", "Free", 500);
    const wasMatched = await inflow("2026-10-05", "Was matched", 500);
    const claimed = await inflow("2026-10-05", "Claimed", 500);
    await importCsv(t, bank.id, ["2026-10-06,SEED ONE,,11.00", "2026-10-06,SEED TWO,,12.00"]);
    const txns = await h.sql<{ id: string }>(
      `SELECT id FROM bank_transactions WHERE company_id = $1 ORDER BY description`,
      [t.company.id]
    );
    const insertMatch = (txnId: string, entryId: string, status: string) =>
      h.sql(
        `INSERT INTO bank_transaction_matches
           (company_id, bank_transaction_id, match_group_id, target_type, journal_entry_id, status)
         VALUES ($1, $2, gen_random_uuid(), 'journal', $3, $4)`,
        [t.company.id, txnId, entryId, status]
      );
    await insertMatch(txns[0].id, wasMatched.id, "reversed");
    await insertMatch(txns[1].id, claimed.id, "active");

    const { storage } = await import("../../server/storage");
    const ids = (await storage.getBankCashCandidateEntries(t.company.id, [gl], [50000])).map(
      (r) => r.entryId
    );
    expect(ids).toContain(free.id);
    expect(ids).toContain(wasMatched.id);
    expect(ids).not.toContain(claimed.id);
  });

  it("does not offer reversed entries or their reversal entries", async () => {
    const { t, gl, inflow } = await setup("Reversal");
    const live = await inflow("2026-10-05", "Live", 700);
    const original = await inflow("2026-10-05", "To reverse", 700);
    const { reverseEntry } = await import("../../server/ledger");
    await reverseEntry(
      original.id,
      { date: "2026-10-06" },
      { actorId: t.user.id, companyId: t.company.id }
    );
    const [row] = await h.sql<{ reversed_by_entry_id: string | null }>(
      `SELECT reversed_by_entry_id FROM journal_entries WHERE id = $1`,
      [original.id]
    );
    expect(row.reversed_by_entry_id).toBeTruthy();
    const reversalId = row.reversed_by_entry_id as string;

    const { storage } = await import("../../server/storage");
    const pool = await storage.getBankCashCandidateEntries(t.company.id, [gl], [70000]);
    const ids = pool.map((r) => r.entryId);
    expect(ids).toEqual([live.id]);
    expect(ids).not.toContain(original.id);
    expect(ids).not.toContain(reversalId);
  });

  it("orders by date then id", async () => {
    const { t, gl, inflow } = await setup("Order");
    const later = await inflow("2026-10-09", "Later", 800);
    const a = await inflow("2026-10-05", "Same day A", 800);
    const b = await inflow("2026-10-05", "Same day B", 800);
    const { storage } = await import("../../server/storage");
    const ids = (await storage.getBankCashCandidateEntries(t.company.id, [gl], [80000])).map(
      (r) => r.entryId
    );
    const sameDay = [a.id, b.id].sort();
    expect(ids).toEqual([...sameDay, later.id]);
  });

  it("takes more than 70,000 statement amounts without a bind-parameter error", async () => {
    const { t, gl, inflow } = await setup("Many amounts");
    const e = await inflow("2026-10-05", "Needle", 123.45);
    const amounts = Array.from({ length: 70_001 }, (_, i) => 100_000 + i);
    amounts.push(12345);
    const { storage } = await import("../../server/storage");
    const pool = await storage.getBankCashCandidateEntries(t.company.id, [gl], amounts);
    expect(pool.map((r) => r.entryId)).toEqual([e.id]);
  }, 60_000);
});
