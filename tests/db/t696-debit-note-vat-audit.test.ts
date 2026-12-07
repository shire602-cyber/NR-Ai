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
async function seedOldNote(
  t: Tenant,
  number: string,
  date: string,
  opts: { billId?: string; costAccountIds?: string[] } = {}
) {
  const { postJournal, withLedgerTx } = await import("../../server/ledger");
  const ap = await accountByCode(t, "2010");
  const vat = await accountByCode(t, "1050");
  const exp = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' AND code LIKE '5%'
       AND is_vat_account IS NOT TRUE ORDER BY code LIMIT 2`,
    [t.company.id]
  );
  expect(exp).toHaveLength(2);
  const costIds = opts.costAccountIds ?? exp.map((e) => e.id);
  const noteId = randomUUID();
  await h.sql(
    `INSERT INTO vendor_debit_notes (id, company_id, vendor_name, debit_note_number, note_date,
        bill_id, subtotal, vat_amount, total_amount, status, recoverable_vat_amount)
     VALUES ($1, $2, 'Supplier LLC', $3, $4::timestamp, $5, 100, 5, 105, 'open', 5)`,
    [noteId, t.company.id, number, `${date}T00:00:00.000Z`, opts.billId ?? null]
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
          { accountId: costIds[0], creditFils: 6000, controlLeg: "any" as const },
          { accountId: costIds[1], creditFils: 4000, controlLeg: "any" as const },
          { accountId: vat.id, creditFils: 500, systemVat: true },
        ],
      },
      { actorId: t.user.id, tx }
    )
  );
  return { noteId, entryId: entry.id, expenseIds: costIds };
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
    const first = await applyCorrections([{ note: mine[0], plan }], unreg.user.id, {
      zeroRecoverable: true,
    });
    expect(first).toEqual([expect.objectContaining({ status: "posted" })]);
    expect(await vatNet(unreg, bad.noteId)).toBe(0);
    const [rec] = await h.sql<{ r: string }>(
      `SELECT recoverable_vat_amount::text AS r FROM vendor_debit_notes WHERE id = $1`,
      [bad.noteId]
    );
    expect(Number(rec.r)).toBe(0);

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

  it("a bill that recovered VAT while registered keeps its note's 1050 credit: review only, never applied", async () => {
    const t = await h.createTenant();
    const bill = await t.as.post(`/api/companies/${t.company.id}/bills`, {
      vendor_name: "Supplier LLC",
      bill_number: "CH-696",
      bill_date: "2026-11-10",
      due_date: "2026-12-10",
      line_items: [{ description: "Supplies", quantity: 1, unit_price: 100, vat_rate: 5 }],
    });
    expect(bill.status, bill.text).toBe(200);
    const ap = await t.as.post(`/api/bills/${bill.body.id}/approve`, {});
    expect(ap.status, ap.text).toBe(200);
    await h.sql(`UPDATE companies SET tax_registration_type = 'Non-registered' WHERE id = $1`, [
      t.company.id,
    ]);
    const linked = await seedOldNote(t, "DN-LINKED", "2026-11-15", { billId: bill.body.id });
    const standalone = await seedOldNote(t, "DN-ALONE", "2026-11-16");
    const s1 = await findAffectedNotes(q, "unregistered", t.company.id);
    expect(s1.map((n) => n.noteId)).toEqual([standalone.noteId]);
    const review = await findAffectedNotes(q, "bill_recovered", t.company.id);
    expect(review.map((n) => n.noteId)).toEqual([linked.noteId]);
    const p = planCorrection(review[0]);
    expect(p.skipReason).toMatch(/bill recovered VAT/);
    const { applyCorrections } = await import("../../scripts/ops/t696-apply");
    const res = await applyCorrections([{ note: review[0], plan: p }], t.user.id);
    expect(res[0].status).toBe("skipped");
    expect(await vatNet(t, linked.noteId)).toBe(500);
  });

  it("a note crediting an inventory control or fixed-asset cost account is planned but never applied", async () => {
    const t = await h.createTenant({
      companyColumns: { trn_vat_number: null, tax_registration_type: "Non-registered" },
    });
    const inv = await accountByCode(t, "1070");
    const exp = await h.sql<{ id: string }>(
      `SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' AND code LIKE '5%'
         AND is_vat_account IS NOT TRUE ORDER BY code LIMIT 3`,
      [t.company.id]
    );
    const control = await seedOldNote(t, "DN-INV", "2026-03-10", {
      costAccountIds: [inv.id, exp[0].id],
    });
    await h.sql(
      `INSERT INTO fixed_assets (company_id, asset_name, category, purchase_date, purchase_cost,
          useful_life_years, cost_account_id)
       VALUES ($1, 'Van', 'vehicles', '2026-01-01', 1000, 5, $2)`,
      [t.company.id, exp[2].id]
    );
    const asset = await seedOldNote(t, "DN-ASSET", "2026-03-11", {
      costAccountIds: [exp[1].id, exp[2].id],
    });
    const found = await findAffectedNotes(q, "unregistered", t.company.id);
    const byId = new Map(found.map((n) => [n.noteId, n]));
    expect(byId.get(control.noteId)!.reviewReason).toMatch(/control/);
    expect(byId.get(asset.noteId)!.reviewReason).toMatch(/fixed-asset/);
    const { applyCorrections } = await import("../../scripts/ops/t696-apply");
    const res = await applyCorrections(
      found.map((n) => ({ note: n, plan: planCorrection(n) })),
      t.user.id
    );
    expect(res.map((r) => r.status)).toEqual(["skipped", "skipped"]);
    expect(await vatNet(t, control.noteId)).toBe(500);
    expect(await vatNet(t, asset.noteId)).toBe(500);
  });

  it("a note voided between plan and apply is skipped", async () => {
    const t = await h.createTenant({
      companyColumns: { trn_vat_number: null, tax_registration_type: "Non-registered" },
    });
    const n = await seedOldNote(t, "DN-VOID", "2026-03-10");
    const [found] = await findAffectedNotes(q, "unregistered", t.company.id);
    const plan = planCorrection(found);
    await h.sql(`UPDATE vendor_debit_notes SET status = 'void' WHERE id = $1`, [n.noteId]);
    const { applyCorrections } = await import("../../scripts/ops/t696-apply");
    const res = await applyCorrections([{ note: found, plan }], t.user.id);
    expect(res[0]).toMatchObject({ status: "skipped", reason: "note is void or missing" });
    expect(await vatNet(t, n.noteId)).toBe(500);
  });

  it("a reversed correction replays as failed; --zero-recoverable also applies when already corrected", async () => {
    const t = await h.createTenant({
      companyColumns: { trn_vat_number: null, tax_registration_type: "Non-registered" },
    });
    const n = await seedOldNote(t, "DN-REV", "2026-03-10");
    const [found] = await findAffectedNotes(q, "unregistered", t.company.id);
    const plan = planCorrection(found);
    const { applyCorrections } = await import("../../scripts/ops/t696-apply");
    const first = await applyCorrections([{ note: found, plan }], t.user.id);
    expect(first[0].status).toBe("posted");

    // Already corrected: the opt-in zeroing still happens and is audited.
    const again = await applyCorrections([{ note: found, plan }], t.user.id, {
      zeroRecoverable: true,
    });
    expect(again[0].status).toBe("already_corrected");
    const [rec] = await h.sql<{ r: string }>(
      `SELECT recoverable_vat_amount::text AS r FROM vendor_debit_notes WHERE id = $1`,
      [n.noteId]
    );
    expect(Number(rec.r)).toBe(0);
    const audits = await h.sql(
      `SELECT 1 FROM audit_logs WHERE company_id = $1 AND action = 'debit_note.zero_recoverable_vat'
          AND resource_id = $2`,
      [t.company.id, n.noteId]
    );
    expect(audits).toHaveLength(1);

    // Mark the correction as reversed (fixture): the audit lists the note again and apply refuses.
    await h.sql(
      `UPDATE journal_entries SET reversed_by_entry_id = $2
        WHERE id = $1 AND company_id = $3`,
      [first[0].entryId, n.entryId, t.company.id]
    );
    const [again2] = await findAffectedNotes(q, "unregistered", t.company.id);
    expect(again2.noteId).toBe(n.noteId);
    const res = await applyCorrections([{ note: again2, plan: planCorrection(again2) }], t.user.id);
    expect(res[0].status).toBe("failed");
    expect(res[0].reason).toMatch(/reversed/);
  });

  it("voiding a corrected note reverses both the note entry and the correction", async () => {
    const t = await h.createTenant({
      companyColumns: { trn_vat_number: null, tax_registration_type: "Non-registered" },
    });
    const n = await seedOldNote(t, "DN-VOIDFIX", "2026-03-10");
    const [found] = await findAffectedNotes(q, "unregistered", t.company.id);
    const { applyCorrections } = await import("../../scripts/ops/t696-apply");
    const res = await applyCorrections([{ note: found, plan: planCorrection(found) }], t.user.id);
    expect(res[0].status).toBe("posted");
    const v = await t.as.post(`/api/companies/${t.company.id}/debit-notes/${n.noteId}/void`, {
      reason: "T-696 void",
    });
    expect(v.status, v.text).toBeLessThan(300);
    const live = await h.sql<{ id: string; reversed_by_entry_id: string | null; source: string }>(
      `SELECT id, reversed_by_entry_id, source FROM journal_entries
        WHERE company_id = $1 AND source_id = $2 AND source IN ('vendor_debit_note', 'vendor_debit_note_vat_fix')`,
      [t.company.id, n.noteId]
    );
    expect(live).toHaveLength(2);
    expect(live.every((e) => e.reversed_by_entry_id !== null)).toBe(true);
    const nets = await h.sql<{ code: string; fils: string }>(
      `SELECT a.code, SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100))::text AS fils
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.company_id = $1 AND je.source_id = $2 AND je.status = 'posted'
        GROUP BY a.code`,
      [t.company.id, n.noteId]
    );
    expect(nets.filter((r) => Number(r.fils) !== 0)).toEqual([]);
    expect(await vatNet(t, n.noteId)).toBe(0);
  });
});
