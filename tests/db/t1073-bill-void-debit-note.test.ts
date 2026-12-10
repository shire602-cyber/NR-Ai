/**
 * T-1073 item 2: voiding or revising a bill that has a live supplier debit note is refused
 * ("void the debit note first"). Before, the bill's void reversed its whole journal while the
 * note still held its own reversal, so expense, VAT and A/P were reversed twice.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function balance(t: Tenant, code: string): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.credit*100) - ROUND(jl.debit*100)), 0)::bigint AS n
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  return Number(rows[0].n);
}

async function billWithNote(t: Tenant) {
  const office = await accountByCode(t, "5010");
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Gulf Office Supplies LLC",
    vendor_trn: "100222333400003",
    bill_date: "2026-03-10",
    line_items: [
      { description: "Chairs", quantity: 4, unit_price: 500, vat_rate: 5, account_id: office.id },
    ],
  });
  expect(b.status, b.text).toBe(200);
  expect((await t.as.post(`/api/bills/${b.body.id}/approve`, {})).status).toBe(200);
  const dn = await t.as.post(`${base(t)}/debit-notes`, {
    bill_id: b.body.id,
    note_date: "2026-03-20",
    reason: "One chair returned damaged",
    lines: [{ description: "Chairs", amount: 500, vat_rate: 5, account_id: office.id }],
  });
  expect(dn.status, dn.text).toBe(201);
  return { bill: b.body as { id: string }, note: dn.body as { id: string } };
}

describe("T-1073 bill void / revise with a live debit note", () => {
  it("refuses to void or revise the bill until the debit note is voided; nothing posts twice", async () => {
    const t = await h.createTenant();
    const { bill, note } = await billWithNote(t);
    const ap = await balance(t, "2010");
    expect(ap).toBe(210_000 - 52_500);

    const v = await t.as.post(`/api/bills/${bill.id}/void`, { reason: "Duplicate" });
    expect(v.status, v.text).toBe(409);
    expect(v.body.code).toBe("DEBIT_NOTE_ON_BILL");
    const r = await t.as.post(`/api/bills/${bill.id}/revise`, {
      reason: "Fix",
      line_items: [{ description: "Chairs", quantity: 3, unit_price: 500, vat_rate: 5 }],
    });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("DEBIT_NOTE_ON_BILL");
    expect(await balance(t, "2010")).toBe(ap);

    expect((await t.as.post(`${base(t)}/debit-notes/${note.id}/void`, { reason: "x" })).status).toBe(
      200
    );
    const ok = await t.as.post(`/api/bills/${bill.id}/void`, { reason: "Duplicate" });
    expect(ok.status, ok.text).toBe(200);
    expect(await balance(t, "2010")).toBe(0);
    expect(await balance(t, "5010")).toBe(0);
    expect(await balance(t, "1050")).toBe(0);
  });
});
