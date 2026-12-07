/**
 * T-745: a debit note on a partly-VAT ("mixed") bill never defaults 5% VAT onto a line it cannot
 * identify. A note line must carry its vat_rate on a mixed bill (DEBIT_NOTE_VAT_RATE_REQUIRED),
 * an explicit vat_rate:0 returns a zero-rated line with no input VAT, and the notes on one bill
 * together never reverse more VAT than the bill posted. A fully standard bill keeps the 5%
 * default.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const date = dubaiIso(new Date(Date.now() - 20 * 86_400_000));

async function approvedBill(t: Tenant, rates: number[]) {
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Supplier",
    bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
    bill_date: date,
    due_date: "2026-12-31",
    line_items: rates.map((r, i) => ({
      description: `Line ${i}`,
      quantity: 1,
      unit_price: 1000,
      vat_rate: r,
    })),
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return b.body.id as string;
}

const post = (t: Tenant, billId: string, lines: Array<Record<string, unknown>>) =>
  t.as.post(`${base(t)}/debit-notes`, {
    bill_id: billId,
    note_date: date,
    reason: "Return",
    lines,
  });

async function noteRow(id: string) {
  const [r] = await h.sql<{ vat_amount: string; total_amount: string }>(
    `SELECT vat_amount::text, total_amount::text FROM vendor_debit_notes WHERE id = $1`,
    [id]
  );
  return { vat: Number(r.vat_amount), total: Number(r.total_amount) };
}

async function inputVatCredit(t: Tenant, noteId: string) {
  const [r] = await h.sql<{ n: string }>(
    `SELECT COALESCE(SUM(jl.credit - jl.debit), 0)::text AS n
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.source_id = $2 AND a.code = '1050'`,
    [t.company.id, noteId]
  );
  return Number(r.n);
}

describe("T-745 debit note on a partly-VAT bill", () => {
  it("a mixed bill refuses a note line that omits vat_rate", async () => {
    const t = await h.createTenant({ name: "T745 mixed" });
    const billId = await approvedBill(t, [5, 0]);
    const r = await post(t, billId, [{ description: "Return", amount: 1000 }]);
    expect(r.status, r.text).toBe(422);
    expect(r.text).toContain("DEBIT_NOTE_VAT_RATE_REQUIRED");
    const none = await h.sql(`SELECT 1 FROM vendor_debit_notes WHERE company_id = $1`, [
      t.company.id,
    ]);
    expect(none).toHaveLength(0);
  });

  it("a mixed bill: returning the zero-rated line with vat_rate 0 books no input VAT", async () => {
    const t = await h.createTenant({ name: "T745 zero" });
    const billId = await approvedBill(t, [5, 0]);
    const r = await post(t, billId, [{ description: "Return", amount: 1000, vat_rate: 0 }]);
    expect(r.status, r.text).toBe(201);
    expect(await noteRow(r.body.id)).toEqual({ vat: 0, total: 1000 });
    expect(await inputVatCredit(t, r.body.id)).toBe(0);
  });

  it("notes on one bill never reverse more VAT than the bill posted", async () => {
    const t = await h.createTenant({ name: "T745 cap" });
    const billId = await approvedBill(t, [5, 0]); // bill VAT 50
    // First note wrongly carries 5% on the zero-rated line: it takes the whole 50.
    const n1 = await post(t, billId, [{ description: "Return", amount: 1000, vat_rate: 5 }]);
    expect(n1.status, n1.text).toBe(201);
    // Second note on the taxed line has nothing left to reverse: its VAT is capped to 0.
    const n2 = await post(t, billId, [{ description: "Return", amount: 1000, vat_rate: 5 }]);
    expect(n2.status, n2.text).toBe(201);
    const a = await noteRow(n1.body.id);
    const b = await noteRow(n2.body.id);
    expect(a.vat + b.vat).toBeLessThanOrEqual(50);
    expect(b.vat).toBe(0);
    expect(await inputVatCredit(t, n2.body.id)).toBe(0);
  });

  it("a fully standard bill keeps the 5% default for an omitted vat_rate", async () => {
    const t = await h.createTenant({ name: "T745 std" });
    const billId = await approvedBill(t, [5, 5]);
    const r = await post(t, billId, [{ description: "Return", amount: 800 }]);
    expect(r.status, r.text).toBe(201);
    expect(await noteRow(r.body.id)).toEqual({ vat: 40, total: 840 });
    expect(await inputVatCredit(t, r.body.id)).toBeCloseTo(40, 2);
  });
});
