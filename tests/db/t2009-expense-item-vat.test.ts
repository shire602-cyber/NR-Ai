/**
 * T-2009: expense-claim input VAT recoverability is decided per item, by that item's own date.
 * A claim with items on both sides of tax_registration_date recovers (Dr 1050) only the later
 * item; the earlier item's VAT stays in its expense line. VAT 201 (computeVat201, Box 9), the
 * FAF purchase listing and the collectExpenseClaims contribution all report the later item only.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const REG = "2026-03-01";
const BEFORE = "2026-02-10";
const AFTER = "2026-03-15";
const Q1 = { from: "2026-01-01", to: "2026-03-31" };

const tenant = () =>
  h.createTenant({
    name: "T2009",
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
      tax_registration_date: REG,
    },
  });

const item = (date: string, amount: number, vat: number) => ({
  expense_date: date,
  category: "Travel",
  description: "Taxi",
  amount,
  vat_amount: vat,
  has_tax_invoice: true,
});

async function approve(t: Tenant, items: Array<Record<string, unknown>>) {
  const c = await t.as.post(`/api/companies/${t.company.id}/expense-claims`, {
    title: "Claim",
    items,
  });
  expect(c.status, c.text).toBe(200);
  expect((await t.as.post(`/api/expense-claims/${c.body.id}/submit`, {})).status).toBe(200);
  const a = await t.as.post(`/api/expense-claims/${c.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return c.body.id as string;
}

async function lines(t: Tenant) {
  const rows = await h.sql<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, l.debit::text AS debit, l.credit::text AS credit
       FROM journal_entries je
       JOIN journal_lines l ON l.entry_id = je.id
       JOIN accounts a ON a.id = l.account_id
      WHERE je.company_id = $1 AND je.source = 'expense_claim'`,
    [t.company.id]
  );
  const sum = (pred: (c: string) => boolean, k: "debit" | "credit") =>
    rows.filter((r) => pred(r.code)).reduce((s, r) => s + Number(r[k]), 0);
  return {
    input: sum((c) => c === "1050", "debit"),
    expense: sum((c) => c.startsWith("5"), "debit"),
    payable: sum((c) => !c.startsWith("5") && c !== "1050", "credit"),
  };
}

/** Net (debit - credit, in fils) per account code over every entry of the company. */
async function netByCode(t: Tenant) {
  const rows = await h.sql<{ code: string; net: string }>(
    `SELECT a.code, SUM(ROUND(l.debit * 100) - ROUND(l.credit * 100))::text AS net
       FROM journal_entries je
       JOIN journal_lines l ON l.entry_id = je.id
       JOIN accounts a ON a.id = l.account_id
      WHERE je.company_id = $1 AND je.status = 'posted'
      GROUP BY a.code`,
    [t.company.id]
  );
  return Object.fromEntries(rows.map((r) => [r.code, Number(r.net)]));
}

async function vat(t: Tenant) {
  const { computeVat201 } = await import("../../server/tax/vat-engine");
  return computeVat201({ companyId: t.company.id, ...Q1, allowIncomplete: true });
}

describe("T-2009 per-item expense-claim VAT recoverability", () => {
  it("straddling claim: only the later item's VAT is Dr 1050, Box 9, FAF and the engine row", async () => {
    const t = await tenant();
    const id = await approve(t, [item(BEFORE, 100, 5), item(AFTER, 200, 10)]);
    const l = await lines(t);
    expect(l.input).toBeCloseTo(10, 2);
    expect(l.expense).toBeCloseTo(305, 2);
    expect(l.payable).toBeCloseTo(315, 2);

    const v = await vat(t);
    expect(v.boxes.box9ExpensesAmount).toBe(200);
    expect(v.boxes.box9ExpensesVat).toBe(10);
    expect(v.reconciliation.unexplainedInputFils).toBe(0);
    const rows = v.contributions.filter((c) => c.sourceType === "expense_claim");
    expect(rows).toHaveLength(1);
    expect(rows[0].boxes.box9ExpensesAmount).toBe(20000);
    expect(rows[0].boxes.box9ExpensesVat).toBe(1000);

    const { buildFaf } = await import("../../server/services/faf-export.service");
    const faf = await buildFaf({ companyId: t.company.id, ...Q1 });
    // The FAF carries expense-claim VAT in its recoverable adjustments (not a purchase listing).
    expect(faf.reconciliation.vat201RecoverableVatFils).toBe(1000);
    expect(faf.reconciliation.adjustmentsRecoverableVatFils).toBe(1000);
    expect(faf.reconciliation.purchaseVatDifferenceFils).toBe(0);

    // Reversing the claim claws back only the recoverable item.
    const rej = await t.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "Dup" });
    expect(rej.status, rej.text).toBe(200);
    const after = await vat(t);
    expect(after.boxes.box9ExpensesAmount).toBe(0);
    expect(after.boxes.box9ExpensesVat).toBe(0);
    // The approval and reversal entries net 1050, the expense account(s) and 2045 to 0 fils.
    const net = await netByCode(t);
    expect(Object.keys(net).length).toBeGreaterThan(0);
    for (const code of Object.keys(net)) expect(net[code], code).toBe(0);
  });

  it("an item dated exactly on the registration day is recoverable and in Box 9", async () => {
    const t = await tenant();
    await approve(t, [item(REG, 100, 5), item(BEFORE, 50, 2.5)]);
    const l = await lines(t);
    expect(l.input).toBeCloseTo(5, 2);
    const v = await vat(t);
    expect(v.boxes.box9ExpensesAmount).toBe(100);
    expect(v.boxes.box9ExpensesVat).toBe(5);
  });

  it("a company with no tax_registration_date recovers all items", async () => {
    const t = await tenant();
    await h.sql(`UPDATE companies SET tax_registration_date = NULL WHERE id = $1`, [t.company.id]);
    await approve(t, [item(BEFORE, 100, 5), item(AFTER, 200, 10)]);
    const l = await lines(t);
    expect(l.input).toBeCloseTo(15, 2);
    const v = await vat(t);
    expect(v.boxes.box9ExpensesAmount).toBe(300);
    expect(v.boxes.box9ExpensesVat).toBe(15);
  });

  it("legacy claim (all items' VAT on 1050, date set afterwards) reports all items and reverses to zero", async () => {
    const t = await tenant();
    await h.sql(`UPDATE companies SET tax_registration_date = NULL WHERE id = $1`, [t.company.id]);
    const id = await approve(t, [item(BEFORE, 100, 5), item(AFTER, 200, 10)]);
    // The registration date is set after the claim was approved.
    await h.sql(`UPDATE companies SET tax_registration_date = $2 WHERE id = $1`, [
      t.company.id,
      REG,
    ]);
    const v = await vat(t);
    expect(v.boxes.box9ExpensesAmount).toBe(300);
    expect(v.boxes.box9ExpensesVat).toBe(15);
    expect(v.issues.some((i) => i.code === "EXPENSE_CLAIM_VAT_UNRECONCILED")).toBe(false);

    const rej = await t.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "Dup" });
    expect(rej.status, rej.text).toBe(200);
    const after = await vat(t);
    expect(after.boxes.box9ExpensesAmount).toBe(0);
    expect(after.boxes.box9ExpensesVat).toBe(0);
    const net = await netByCode(t);
    for (const code of Object.keys(net)) expect(net[code], code).toBe(0);
  });

  it("claim entirely before the registration date: no 1050, nothing in Box 9", async () => {
    const t = await tenant();
    await approve(t, [item(BEFORE, 100, 5), item("2026-02-20", 200, 10)]);
    const l = await lines(t);
    expect(l.input).toBe(0);
    expect(l.expense).toBeCloseTo(315, 2);
    const v = await vat(t);
    expect(v.boxes.box9ExpensesAmount).toBe(0);
    expect(v.boxes.box9ExpensesVat).toBe(0);
  });

  it("claim entirely after the registration date: all VAT recovered, as before", async () => {
    const t = await tenant();
    await approve(t, [item(AFTER, 100, 5), item("2026-03-20", 200, 10)]);
    const l = await lines(t);
    expect(l.input).toBeCloseTo(15, 2);
    expect(l.expense).toBeCloseTo(300, 2);
    const v = await vat(t);
    expect(v.boxes.box9ExpensesAmount).toBe(300);
    expect(v.boxes.box9ExpensesVat).toBe(15);
    expect(v.reconciliation.unexplainedInputFils).toBe(0);
  });

  it("posted 1050 matches neither item set: warns, Box 9 VAT is the posted 1050, net is all items", async () => {
    const t = await tenant();
    const id = await approve(t, [
      item(BEFORE, 100, 5),
      item(AFTER, 200, 10),
      item("2026-03-20", 100, 6),
    ]);
    // Posted 1050 is 16 (REG 2026-03-01). Moving the date to 2026-03-18 makes the eligible VAT 6
    // (and all-items VAT 21), so neither set matches the posted fils.
    await h.sql(`UPDATE companies SET tax_registration_date = $2 WHERE id = $1`, [
      t.company.id,
      "2026-03-18",
    ]);
    const v = await vat(t);
    expect(v.issues.some((i) => i.code === "EXPENSE_CLAIM_VAT_UNRECONCILED")).toBe(true);
    expect(v.boxes.box9ExpensesVat).toBe(16);
    expect(v.boxes.box9ExpensesAmount).toBe(400);

    const rej = await t.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "Dup" });
    expect(rej.status, rej.text).toBe(200);
    const after = await vat(t);
    expect(after.boxes.box9ExpensesAmount).toBe(0);
    expect(after.boxes.box9ExpensesVat).toBe(0);
    const net = await netByCode(t);
    expect(Object.keys(net).length).toBeGreaterThan(0);
    for (const code of Object.keys(net)) expect(net[code], code).toBe(0);
  });
});
