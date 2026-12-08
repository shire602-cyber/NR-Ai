/**
 * T-701: a debit note linked to a bill that posted no VAT never invents 5% VAT on a line that
 * omits vat_rate (no 1050 movement, A/P and expense fall by the net only). A bill that did post
 * VAT keeps the old default, and a 50% partial-recovery USD bill still reverses only the
 * recovered share of the VAT through the posted-entry path.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const date = dubaiIso(new Date(Date.now() - 20 * 86_400_000));

async function postedLines(t: Tenant, sourceId: string) {
  return h.sql<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, l.debit::text AS debit, l.credit::text AS credit
       FROM journal_entries je
       JOIN journal_lines l ON l.entry_id = je.id
       JOIN accounts a ON a.id = l.account_id
      WHERE je.company_id = $1 AND je.source_id = $2`,
    [t.company.id, sourceId]
  );
}

async function approvedBill(t: Tenant, vatRate: number, extra: Record<string, unknown> = {}) {
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Supplier",
    bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
    bill_date: date,
    due_date: "2026-12-31",
    ...extra,
    line_items: [{ description: "Supplies", quantity: 1, unit_price: 1000, vat_rate: vatRate }],
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return b.body.id as string;
}

async function noteWithoutRate(t: Tenant, billId: string, extra: Record<string, unknown> = {}) {
  const r = await t.as.post(`${base(t)}/debit-notes`, {
    bill_id: billId,
    note_date: date,
    reason: "Return",
    ...extra,
    lines: [{ description: "Return", amount: 800 }],
  });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

const num = (
  lines: Awaited<ReturnType<typeof postedLines>>,
  code: string,
  side: "debit" | "credit"
) => Number(lines.find((l) => l.code === code)?.[side] ?? 0);

describe("T-701 debit note against a bill that posted no VAT", () => {
  it("a zero-rated bill: a note line without vat_rate moves no 1050 and credits the net only", async () => {
    const t = await h.createTenant({ name: "T701 zero" });
    const id = await noteWithoutRate(t, await approvedBill(t, 0));
    const lines = await postedLines(t, id);
    expect(lines.some((l) => l.code === "1050")).toBe(false);
    expect(num(lines, "2010", "debit")).toBeCloseTo(800, 2);
    expect(num(lines, "5000", "credit")).toBeCloseTo(800, 2);
    const [row] = await h.sql<{ vat_amount: string; total_amount: string }>(
      `SELECT vat_amount::text, total_amount::text FROM vendor_debit_notes WHERE id = $1`,
      [id]
    );
    expect(Number(row.vat_amount)).toBe(0);
    expect(Number(row.total_amount)).toBe(800);
  });

  it("a bill that did post VAT keeps the 5% default (1050 credited 40)", async () => {
    const t = await h.createTenant({ name: "T701 vat" });
    const id = await noteWithoutRate(t, await approvedBill(t, 5));
    const lines = await postedLines(t, id);
    expect(num(lines, "1050", "credit")).toBeCloseTo(40, 2);
    expect(num(lines, "2010", "debit")).toBeCloseTo(840, 2);
  });

  it("a 50% partial-recovery USD bill reverses half the VAT from 1050 and the rest from cost", async () => {
    const t = await h.createTenant({ name: "T701 usd" });
    const rate = await t.as.post(`${base(t)}/exchange-rates`, {
      fromCurrency: "USD",
      rate: 3.6725,
      effectiveDate: dubaiIso(new Date(Date.now() - 40 * 86_400_000)),
    });
    expect(rate.status, rate.text).toBeLessThan(300);
    const billId = await approvedBill(t, 5, { currency: "USD", recoverable_vat_percent: 50 });
    const r = await t.as.post(`${base(t)}/debit-notes`, {
      bill_id: billId,
      note_date: date,
      currency: "USD",
      reason: "Return",
      lines: [{ description: "Return", amount: 800, vat_rate: 5 }],
    });
    expect(r.status, r.text).toBe(201);
    const lines = await postedLines(t, r.body.id);
    // VAT 40 USD: half (20) reversed from 1050 at 3.6725, the other half credited to the expense.
    expect(num(lines, "1050", "credit")).toBeCloseTo(20 * 3.6725, 2);
    expect(num(lines, "5000", "credit")).toBeCloseTo(820 * 3.6725, 2);
    expect(num(lines, "2010", "debit")).toBeCloseTo(840 * 3.6725, 2);
  });
});
