/**
 * T-696 / T-697: the debit-note VAT audit (scripts/ops/t696-queries.ts) finds posted notes that
 * credited Input VAT 1050 for a company that is not VAT registered, leaves a registered company's
 * normal note alone, lists a now-registered company's pre-registration note in the T-697 section,
 * and the apply step (scripts/ops/t696-apply.ts) posts a balanced correction through the ledger
 * kernel that nets 1050 to zero for the note, a second run being a no-op.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import {
  findAffectedNotes,
  groupByCompany,
  planCorrection,
  type Q,
} from "../../scripts/ops/t696-queries";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const q: Q = { query: async (text, params) => ({ rows: await h.sql(text, params) }) };

/** A note posted the way the service did before T-615: Cr cost lines net, Cr 1050, Dr A/P. */
async function seedOldNote(t: Tenant, number: string, date: string) {
  const { postJournal, withLedgerTx } = await import("../../server/ledger");
  const ap = await accountByCode(t, "2010");
  const vat = await accountByCode(t, "1050");
  const exp = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' AND code LIKE '5%'
       AND is_vat_account IS NOT TRUE ORDER BY code LIMIT 2`,
    [t.company.id]
  );
  expect(exp).toHaveLength(2);
  const noteId = randomUUID();
  await h.sql(
    `INSERT INTO vendor_debit_notes (id, company_id, vendor_name, debit_note_number, note_date,
        subtotal, vat_amount, total_amount, status)
     VALUES ($1, $2, 'Supplier LLC', $3, $4::timestamp, 100, 5, 105, 'open')`,
    [noteId, t.company.id, number, `${date}T00:00:00.000Z`]
  );
  const { entry } = await withLedgerTx((tx) =>
    postJournal(
      {
        companyId: t.company.id,
        date,
        memo: "Debit note (pre T-615 shape)",
        status: "posted",
        source: "vendor_debit_note",
        sourceId: noteId,
        idempotencyKey: `vendor_debit_note:${noteId}`,
        lines: [
          { accountId: ap.id, debitFils: 10500, controlLeg: "payables" },
          { accountId: exp[0].id, creditFils: 6000 },
          { accountId: exp[1].id, creditFils: 4000 },
          { accountId: vat.id, creditFils: 500, systemVat: true },
        ],
      },
      { actorId: t.user.id, tx }
    )
  );
  return { noteId, entryId: entry.id, expenseIds: exp.map((e) => e.id) };
}

async function vatNet(t: Tenant, noteId: string) {
  const [r] = await h.sql<{ fils: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.credit*100) - ROUND(jl.debit*100)), 0)::text AS fils
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.source_id = $2 AND je.status = 'posted' AND a.code = '1050'`,
    [t.company.id, noteId]
  );
  return Number(r.fils);
}

describe("T-696 debit note VAT audit", () => {
  it("lists only the unregistered company's 1050 note; apply nets 1050 to zero and is idempotent", async () => {
    const unreg = await h.createTenant({
      companyColumns: { trn_vat_number: null, tax_registration_type: "Non-registered" },
    });
    const reg = await h.createTenant();
    const bad = await seedOldNote(unreg, "DN-OLD-1", "2026-03-10");
    const fine = await seedOldNote(reg, "DN-REG-1", "2026-03-10");

    const found = await findAffectedNotes(q, "unregistered", null);
    const mine = found.filter((n) => [bad.noteId, fine.noteId].includes(n.noteId));
    expect(mine).toHaveLength(1);
    expect(mine[0]).toMatchObject({
      companyId: unreg.company.id,
      noteId: bad.noteId,
      number: "DN-OLD-1",
      entryId: bad.entryId,
      vat1050Fils: 500,
      entryDate: "2026-03-10",
    });
    expect(mine[0].costLines.map((l) => l.creditFils)).toEqual([6000, 4000]);
    const group = groupByCompany(found).find((g) => g.companyId === unreg.company.id)!;
    expect(group).toMatchObject({ noteCount: 1, totalFils: 500, totalAed: "5.00" });
    // company scoping
    expect(await findAffectedNotes(q, "unregistered", reg.company.id)).toEqual([]);

    const plan = planCorrection(mine[0]);
    expect(plan.lines).toEqual([
      expect.objectContaining({ code: "1050", debitFils: 500 }),
      expect.objectContaining({ accountId: bad.expenseIds[0], creditFils: 300 }),
      expect.objectContaining({ accountId: bad.expenseIds[1], creditFils: 200 }),
    ]);

    // Plan mode wrote nothing.
    expect(await vatNet(unreg, bad.noteId)).toBe(500);

    const { applyCorrections } = await import("../../scripts/ops/t696-apply");
    const first = await applyCorrections([{ note: mine[0], plan }], unreg.user.id);
    expect(first).toEqual([expect.objectContaining({ status: "posted" })]);
    expect(await vatNet(unreg, bad.noteId)).toBe(0);

    const [bal] = await h.sql<{ d: string; c: string }>(
      `SELECT SUM(jl.debit)::text AS d, SUM(jl.credit)::text AS c
         FROM journal_lines jl WHERE jl.entry_id = $1`,
      [first[0].entryId]
    );
    expect(bal.d).toBe(bal.c);

    // Audit no longer lists it, and a second apply replays without writing.
    expect((await findAffectedNotes(q, "unregistered", unreg.company.id)).length).toBe(0);
    const second = await applyCorrections([{ note: mine[0], plan }], unreg.user.id);
    expect(second).toEqual([expect.objectContaining({ status: "already_corrected" })]);
    const [cnt] = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM journal_entries
        WHERE company_id = $1 AND source = 'vendor_debit_note_vat_fix'`,
      [unreg.company.id]
    );
    expect(cnt.n).toBe("1");
    expect(await vatNet(reg, fine.noteId)).toBe(500);
  });

  it("T-697: a now-registered company's note dated before its registration date is listed apart", async () => {
    const t = await h.createTenant();
    await h.sql(`UPDATE companies SET tax_registration_date = '2026-06-01' WHERE id = $1`, [
      t.company.id,
    ]);
    const early = await seedOldNote(t, "DN-EARLY", "2026-03-10");
    const late = await seedOldNote(t, "DN-LATE", "2026-07-10");
    const dated = await findAffectedNotes(q, "dated", t.company.id);
    expect(dated.map((n) => n.noteId)).toEqual([early.noteId]);
    expect(late.noteId).not.toBe(early.noteId);
    expect(await findAffectedNotes(q, "unregistered", t.company.id)).toEqual([]);
  });
});
