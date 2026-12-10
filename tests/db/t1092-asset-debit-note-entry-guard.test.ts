/**
 * T-1092: a supplier debit note that lowered a capitalised fixed asset's cost cannot be undone
 * through any other door, so the note stays live exactly when the asset cost stays lowered.
 * Every HTTP route that reverses, voids, edits or deletes the note's journal entry, or the bill's
 * own entry, is tried as an owner and as an accountant; the note, both entries and the asset cost
 * must be unchanged afterwards.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function scenario(name: string) {
  const t = await h.createTenant({ name, planId: "professional" });
  const office = await accountByCode(t, "1210");
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Office Supplies LLC",
    vendor_trn: "100000000000029",
    bill_number: `T1092-${name}`,
    bill_date: "2026-01-01",
    due_date: "2026-12-31",
    line_items: [
      { description: "Desk", quantity: 1, unit_price: 6000, vat_rate: 5, account_id: office.id },
    ],
  });
  expect(b.status, b.text).toBe(200);
  expect((await t.as.post(`/api/bills/${b.body.id}/approve`, {})).status).toBe(200);
  const billId = b.body.id as string;
  const dn = await t.as.post(`${base(t)}/debit-notes`, {
    bill_id: billId,
    note_date: "2026-02-10",
    reason: "Damaged on delivery",
    lines: [{ description: "Desk", amount: 1000, vat_rate: 5, account_id: office.id }],
  });
  expect(dn.status, dn.text).toBeLessThan(300);
  const noteId = dn.body.id as string;
  const entries = async (source: string, sourceId: string) =>
    h.sql<{ id: string; status: string; reversed_by_entry_id: string | null }>(
      `SELECT id, status, reversed_by_entry_id FROM journal_entries
        WHERE company_id = $1 AND source = $2 AND source_id = $3 ORDER BY id`,
      [t.company.id, source, sourceId]
    );
  const noteEntries = await entries("vendor_debit_note", noteId);
  const billEntries = await entries("bill", billId);
  expect(noteEntries.length).toBeGreaterThan(0);
  expect(billEntries.length).toBeGreaterThan(0);
  const snapshot = async () => ({
    cost: (
      await h.sql<{ c: string }>(
        `SELECT purchase_cost::text AS c FROM fixed_assets WHERE source_bill_id = $1`,
        [billId]
      )
    )[0].c,
    note: (
      await h.sql<{ status: string }>(`SELECT status FROM vendor_debit_notes WHERE id = $1`, [
        noteId,
      ])
    )[0].status,
    note_entries: await entries("vendor_debit_note", noteId),
    bill_entries: await entries("bill", billId),
    all_entries: (
      await h.sql<{ n: string }>(
        `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1`,
        [t.company.id]
      )
    )[0].n,
  });
  return { t, office, billId, noteId, noteEntries, billEntries, snapshot };
}

describe("T-1092 asset-recosting debit note cannot be undone through another route", () => {
  for (const role of ["owner", "accountant"]) {
    it(`as ${role}: every journal and document route is refused and nothing changes`, async () => {
      const s = await scenario(`T1092${role}`);
      const { t, office } = s;
      await h.sql(`UPDATE company_users SET role = $1 WHERE company_id = $2 AND user_id = $3`, [
        role,
        t.company.id,
        t.user.id,
      ]);
      const before = await s.snapshot();
      expect(Number(before.cost)).toBe(5000);

      const attempts: Array<[string, () => Promise<{ status: number; body: any; text: string }>]> =
        [];
      for (const [label, entries] of [
        ["note entry", s.noteEntries],
        ["bill entry", s.billEntries],
      ] as const) {
        for (const e of entries) {
          attempts.push([`reverse ${label}`, () => t.as.post(`/api/journal/${e.id}/reverse`, {})]);
          attempts.push([`void ${label}`, () => t.as.post(`/api/journal/${e.id}/void`, {})]);
          attempts.push([
            `edit ${label}`,
            () =>
              t.as.put(`/api/journal/${e.id}`, {
                date: "2026-02-10",
                memo: "edit",
                lines: [
                  { accountId: office.id, debit: 1, credit: 0 },
                  { accountId: office.id, debit: 0, credit: 1 },
                ],
              }),
          ]);
          attempts.push([`delete ${label}`, () => t.as.delete(`/api/journal/${e.id}`)]);
        }
      }
      attempts.push([
        "void note",
        () => t.as.post(`${base(t)}/debit-notes/${s.noteId}/void`, { reason: "x" }),
      ]);
      attempts.push(["void bill", () => t.as.post(`/api/bills/${s.billId}/void`, { reason: "x" })]);
      attempts.push([
        "revise bill",
        () =>
          t.as.post(`/api/bills/${s.billId}/revise`, {
            reason: "x",
            line_items: [{ description: "Desk", quantity: 1, unit_price: 6000, vat_rate: 5 }],
          }),
      ]);

      for (const [label, run] of attempts) {
        const r = await run();
        expect(r.status, `${role}: ${label} -> ${r.status} ${r.text}`).toBe(409);
      }
      expect(await s.snapshot()).toEqual(before);
    });
  }
});
