/**
 * T-615: a debit note follows the same VAT registration predicate bill posting uses.
 * A company that is not VAT registered recovers no input VAT: the note never credits Input VAT
 * 1050 and the VAT engine takes nothing from it. A registered company still reverses 1050.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-02-10";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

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

async function approvedBill(t: Tenant, extra: Record<string, unknown> = {}) {
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Supplier",
    bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
    bill_date: date,
    due_date: "2026-12-31",
    ...extra,
    line_items: [{ description: "Supplies", quantity: 1, unit_price: 1000, vat_rate: 5 }],
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return b.body.id as string;
}

async function setRegistration(t: Tenant, type: string) {
  await h.sql(`UPDATE companies SET tax_registration_type = $2 WHERE id = $1`, [
    t.company.id,
    type,
  ]);
}

async function issue(t: Tenant, billId?: string) {
  const r = await t.as.post(`${base(t)}/debit-notes`, {
    ...(billId ? { bill_id: billId } : { vendor_name: "Supplier" }),
    note_date: date,
    reason: "Return",
    lines: [{ description: "Return", amount: 800, vat_rate: 5 }],
  });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

function check(lines: Awaited<ReturnType<typeof postedLines>>) {
  const dr = lines.reduce((s, l) => s + Number(l.debit), 0);
  const cr = lines.reduce((s, l) => s + Number(l.credit), 0);
  expect(dr).toBeGreaterThan(0);
  expect(dr).toBeCloseTo(cr, 2);
}

describe("T-615 debit note VAT registration", () => {
  for (const linked of [false, true]) {
    it(`unregistered company (${linked ? "linked to a bill" : "stand-alone"}): no Input VAT line, balanced, VAT 201 excludes it`, async () => {
      const t = await h.createTenant({
        name: "T615 Unreg",
        companyColumns: { tax_registration_type: "Non-registered" },
      });
      const id = await issue(t, linked ? await approvedBill(t) : undefined);
      const lines = await postedLines(t, id);
      check(lines);
      expect(lines.some((l) => l.code === "1050")).toBe(false);
      // The whole 840 (net 800 + VAT 40) reduces the expense, none of it VAT.
      expect(Number(lines.find((l) => l.code === "5000")?.credit)).toBeCloseTo(840, 2);
      // The VAT (800 x 5% = 40) is cost: A/P falls by 840 and the expense is credited 840.
      const ap = lines.find((l) => l.code === "2010");
      expect(Number(ap?.debit)).toBeCloseTo(840, 2);
      const [row] = await h.sql<{ recoverable_vat_amount: string }>(
        `SELECT recoverable_vat_amount::text FROM vendor_debit_notes WHERE id = $1`,
        [id]
      );
      expect(Number(row.recoverable_vat_amount)).toBe(0);
      const { computeVat201 } = await import("../../server/tax/vat-engine");
      const vat = await computeVat201({
        companyId: t.company.id,
        from: "2026-01-01",
        to: "2026-03-31",
        allowIncomplete: true,
      });
      expect(vat.contributions.some((c) => c.sourceId === id)).toBe(false);
    });
  }

  it("registered company: Input VAT 1050 is still credited", async () => {
    const t = await h.createTenant({ name: "T615 Reg" });
    const id = await issue(t, await approvedBill(t));
    const lines = await postedLines(t, id);
    check(lines);
    const vat = lines.find((l) => l.code === "1050");
    expect(Number(vat?.credit)).toBeCloseTo(40, 2);
  });

  it("bill posted unregistered, company registers later: the note still credits no 1050", async () => {
    const t = await h.createTenant({
      name: "T615 A",
      companyColumns: { tax_registration_type: "Non-registered" },
    });
    const billId = await approvedBill(t);
    await setRegistration(t, "Standard");
    const lines = await postedLines(t, await issue(t, billId));
    check(lines);
    expect(lines.some((l) => l.code === "1050")).toBe(false);
    expect(Number(lines.find((l) => l.code === "5000")?.credit)).toBeCloseTo(840, 2);
  });

  it("bill posted registered, company deregisters later: the note still reverses 1050", async () => {
    const t = await h.createTenant({ name: "T615 B" });
    const billId = await approvedBill(t);
    await setRegistration(t, "Non-registered");
    const lines = await postedLines(t, await issue(t, billId));
    check(lines);
    expect(Number(lines.find((l) => l.code === "1050")?.credit)).toBeCloseTo(40, 2);
    expect(Number(lines.find((l) => l.code === "5000")?.credit)).toBeCloseTo(800, 2);
  });

  it("reverse-charge bill posted registered, company deregisters later: output VAT is still reversed", async () => {
    const t = await h.createTenant({ name: "T615 RC reg" });
    const billId = await approvedBill(t, { reverse_charge: true });
    await setRegistration(t, "Non-registered");
    const lines = await postedLines(t, await issue(t, billId));
    check(lines);
    expect(Number(lines.find((l) => l.code === "1050")?.credit)).toBeCloseTo(40, 2);
    expect(Number(lines.find((l) => l.code === "2020")?.debit)).toBeCloseTo(40, 2);
  });

  it("reverse-charge bill of an unregistered company: no VAT lines, A/P falls by the net", async () => {
    const t = await h.createTenant({
      name: "T615 RC unreg",
      companyColumns: { tax_registration_type: "Non-registered" },
    });
    const billId = await approvedBill(t, { reverse_charge: true });
    const lines = await postedLines(t, await issue(t, billId));
    check(lines);
    expect(lines.some((l) => l.code === "1050" || l.code === "2020")).toBe(false);
    expect(Number(lines.find((l) => l.code === "2010")?.debit)).toBeCloseTo(800, 2);
    expect(Number(lines.find((l) => l.code === "5000")?.credit)).toBeCloseTo(800, 2);
  });
});
