/**
 * T-697: input VAT is recoverable only on documents dated on or after tax_registration_date.
 * A back-dated bill or stand-alone debit note recovers nothing (no Input VAT 1050, nothing in
 * VAT 201 Box 9); documents on or after the registration date still do.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const BEFORE = "2026-02-10";
const AFTER = "2026-03-15";

async function lines(t: Tenant, sourceId: string) {
  return h.sql<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, l.debit::text AS debit, l.credit::text AS credit
       FROM journal_entries je
       JOIN journal_lines l ON l.entry_id = je.id
       JOIN accounts a ON a.id = l.account_id
      WHERE je.company_id = $1 AND je.source_id = $2`,
    [t.company.id, sourceId]
  );
}

async function bill(t: Tenant, date: string) {
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Supplier",
    bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
    bill_date: date,
    due_date: "2026-12-31",
    line_items: [{ description: "Supplies", quantity: 1, unit_price: 1000, vat_rate: 5 }],
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return b.body.id as string;
}

async function note(t: Tenant, date: string) {
  const r = await t.as.post(`${base(t)}/debit-notes`, {
    vendor_name: "Supplier",
    note_date: date,
    reason: "Return",
    lines: [{ description: "Return", amount: 800, vat_rate: 5 }],
  });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function tenant() {
  return h.createTenant({
    name: "T697",
    companyColumns: { tax_registration_date: "2026-03-01" },
  });
}

describe("T-697 documents dated before tax_registration_date recover no input VAT", () => {
  it("back-dated bill: no 1050 debit, VAT stays in the expense, absent from VAT 201 Box 9", async () => {
    const t = await tenant();
    const id = await bill(t, BEFORE);
    const posted = await lines(t, id);
    expect(posted.some((l) => l.code === "1050")).toBe(false);
    expect(Number(posted.find((l) => l.code === "5000")?.debit)).toBeCloseTo(1050, 2);

    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const vat = await computeVat201({
      companyId: t.company.id,
      from: "2026-01-01",
      to: "2026-03-31",
      allowIncomplete: true,
    });
    expect(
      vat.contributions.some((c) => c.sourceId === id && (c.boxes.box9ExpensesVat ?? 0) > 0)
    ).toBe(false);
  });

  it("bill dated on the registration date still recovers input VAT", async () => {
    const t = await tenant();
    const posted = await lines(t, await bill(t, "2026-03-01"));
    expect(Number(posted.find((l) => l.code === "1050")?.debit)).toBeCloseTo(50, 2);
    const later = await lines(t, await bill(t, AFTER));
    expect(Number(later.find((l) => l.code === "1050")?.debit)).toBeCloseTo(50, 2);
  });

  it("back-dated stand-alone debit note credits no 1050; a later one does", async () => {
    const t = await tenant();
    const early = await lines(t, await note(t, BEFORE));
    expect(early.some((l) => l.code === "1050")).toBe(false);
    expect(Number(early.find((l) => l.code === "5000")?.credit)).toBeCloseTo(840, 2);
    const late = await lines(t, await note(t, AFTER));
    expect(Number(late.find((l) => l.code === "1050")?.credit)).toBeCloseTo(40, 2);
  });

  it("no recorded registration date means no cut-off", async () => {
    const t = await h.createTenant({ name: "T697 undated" });
    const posted = await lines(t, await bill(t, BEFORE));
    expect(Number(posted.find((l) => l.code === "1050")?.debit)).toBeCloseTo(50, 2);
  });
});
