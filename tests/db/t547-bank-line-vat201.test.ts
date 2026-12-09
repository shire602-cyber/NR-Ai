/**
 * T-547: pin the VAT 201 treatment of bank-line entries posted through create-entry.
 * A bank line dated today (Dubai) is posted through the real route; the boxes come from
 * computeVat201 for the period that contains today, and tie to the VAT GL account sums.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const today = () => dubaiIso(new Date());

async function vatTenant(columns: Record<string, unknown> = {}) {
  return h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
      ...columns,
    },
  });
}

/** Imports one line (outflow = debit column, inflow = credit column) and returns its id. */
async function line(t: Tenant, kind: "out" | "in", description: string) {
  const bank = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "Main",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(bank.status, bank.text).toBe(201);
  const row =
    kind === "out" ? `${today()},${description},105.00,` : `${today()},${description},,105.00`;
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: bank.body.id,
    csvContent: `Date,Description,Debit,Credit\n${row}`,
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const list = await t.as.get(
    `${base(t)}/bank-statements/transactions?bankAccountId=${bank.body.id}`
  );
  return list.body.find((l: { description: string }) => l.description === description).id as string;
}

async function boxes(t: Tenant) {
  const { computeVat201, loadVatCompany } = await import("../../server/tax/vat-engine");
  const { periodContaining } = await import("../../server/tax/vat-periods");
  const company = await loadVatCompany(t.company.id);
  const p = periodContaining(today(), company.frequency, company.startMonth);
  return computeVat201({ companyId: t.company.id, ...p, allowIncomplete: true });
}

/** Net VAT per GL account over posted entries (reversals included, so an unmatch nets to zero). */
async function glVat(t: Tenant) {
  const [r] = await h.sql<{ output_vat: string; input_vat: string }>(
    `SELECT COALESCE(SUM(CASE WHEN a.code = '2020' THEN jl.credit - jl.debit END), 0)::text AS output_vat,
            COALESCE(SUM(CASE WHEN a.code = '1050' THEN jl.debit - jl.credit END), 0)::text AS input_vat
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted'`,
    [t.company.id]
  );
  return { output: Number(r.output_vat), input: Number(r.input_vat) };
}

describe("T-547 bank-line entries on the VAT 201", () => {
  it("outflow 105.00 standard -> Boxes 9/10 once (5.00 input VAT)", async () => {
    const t = await vatTenant();
    const id = await line(t, "out", "OFFICE SUPPLIES");
    const exp = await accountByCode(t, "5000");
    const r = await t.as.post(`${base(t)}/bank-statements/${id}/create-entry`, {
      accountId: exp.id,
      vatTreatment: "standard",
    });
    expect(r.status, r.text).toBe(201);
    const vat = await boxes(t);
    expect(vat.boxes.box9ExpensesAmount).toBe(100);
    expect(vat.boxes.box9ExpensesVat).toBe(5);
    expect(vat.boxes.box10ReverseChargeVat).toBe(0);
    expect(vat.boxes.box11TotalVat).toBe(5);
  });

  it("inflow 105.00 standard -> Box 1 for the company emirate once; no emirate -> COMPANY_EMIRATE_MISSING", async () => {
    const t = await vatTenant();
    const id = await line(t, "in", "CLIENT RECEIPT");
    const income = await accountByCode(t, "4010");
    const r = await t.as.post(`${base(t)}/bank-statements/${id}/create-entry`, {
      accountId: income.id,
      vatTreatment: "standard",
    });
    expect(r.status, r.text).toBe(201);
    const vat = await boxes(t);
    expect(vat.boxes.box1bDubaiAmount).toBe(100);
    expect(vat.boxes.box1bDubaiVat).toBe(5);
    expect(vat.boxes.box9ExpensesVat).toBe(0);

    const t2 = await vatTenant({ emirate: null });
    const id2 = await line(t2, "in", "CLIENT RECEIPT");
    const income2 = await accountByCode(t2, "4010");
    const r2 = await t2.as.post(`${base(t2)}/bank-statements/${id2}/create-entry`, {
      accountId: income2.id,
      vatTreatment: "standard",
    });
    expect(r2.status, r2.text).toBe(201);
    const noEmirate = await boxes(t2);
    expect(noEmirate.issues.map((i) => i.code)).toContain("COMPANY_EMIRATE_MISSING");
  });

  it("zero-rated inflow -> Box 4; exempt inflow -> Box 5", async () => {
    const t = await vatTenant();
    const income = await accountByCode(t, "4010");
    const z = await line(t, "in", "EXPORT RECEIPT");
    const rz = await t.as.post(`${base(t)}/bank-statements/${z}/create-entry`, {
      accountId: income.id,
      vatTreatment: "zero_rated",
    });
    expect(rz.status, rz.text).toBe(201);
    const afterZero = await boxes(t);
    expect(afterZero.boxes.box4ZeroRatedAmount).toBe(105);
    expect(afterZero.boxes.box5ExemptAmount).toBe(0);

    const t2 = await vatTenant();
    const e = await line(t2, "in", "EXEMPT RECEIPT");
    const income2 = await accountByCode(t2, "4010");
    const re = await t2.as.post(`${base(t2)}/bank-statements/${e}/create-entry`, {
      accountId: income2.id,
      vatTreatment: "exempt",
    });
    expect(re.status, re.text).toBe(201);
    const afterExempt = await boxes(t2);
    expect(afterExempt.boxes.box5ExemptAmount).toBe(105);
    expect(afterExempt.boxes.box4ZeroRatedAmount).toBe(0);
  });

  it("a draft entry does not count until confirm-entry", async () => {
    const t = await vatTenant();
    const id = await line(t, "out", "DRAFT SUPPLIES");
    const exp = await accountByCode(t, "5000");
    const r = await t.as.post(`${base(t)}/bank-statements/${id}/create-entry`, {
      accountId: exp.id,
      vatTreatment: "standard",
      postingMode: "draft",
    });
    expect(r.status, r.text).toBe(201);
    expect((await boxes(t)).boxes.box9ExpensesVat).toBe(0);
    const c = await t.as.post(`${base(t)}/bank-statements/${id}/confirm-entry`, {});
    expect(c.status, c.text).toBe(200);
    expect((await boxes(t)).boxes.box9ExpensesVat).toBe(5);
  });

  it("unmatch returns the boxes to zero", async () => {
    const t = await vatTenant();
    const id = await line(t, "out", "UNMATCH SUPPLIES");
    const exp = await accountByCode(t, "5000");
    const r = await t.as.post(`${base(t)}/bank-statements/${id}/create-entry`, {
      accountId: exp.id,
      vatTreatment: "standard",
    });
    expect(r.status, r.text).toBe(201);
    expect((await boxes(t)).boxes.box9ExpensesVat).toBe(5);
    const un = await t.as.delete(`${base(t)}/bank-statements/${id}/match`);
    expect(un.status, un.text).toBeLessThan(300);
    const after = await boxes(t);
    expect(after.boxes.box9ExpensesAmount).toBe(0);
    expect(after.boxes.box9ExpensesVat).toBe(0);
    expect(after.boxes.box9ExpensesAdj).toBe(0);
    // Reversal pairs may be listed as zero-delta adjustments; the summed contributions are zero.
    const sum = after.contributions.reduce(
      (n, c) => n + Object.values(c.boxes).reduce((m, v) => m + Number(v ?? 0), 0),
      0
    );
    expect(sum).toBe(0);
    expect(await glVat(t)).toEqual({ output: 0, input: 0 });
  });

  it("the boxes tie to the VAT GL account sums with no double counting", async () => {
    const t = await vatTenant();
    const exp = await accountByCode(t, "5000");
    const income = await accountByCode(t, "4010");
    const out = await line(t, "out", "TIE SUPPLIES");
    const o = await t.as.post(`${base(t)}/bank-statements/${out}/create-entry`, {
      accountId: exp.id,
      vatTreatment: "standard",
    });
    expect(o.status, o.text).toBe(201);

    const inn = await line(t, "in", "TIE RECEIPT");
    const i = await t.as.post(`${base(t)}/bank-statements/${inn}/create-entry`, {
      accountId: income.id,
      vatTreatment: "standard",
    });
    expect(i.status, i.text).toBe(201);
    const vat = await boxes(t);
    const gl = await glVat(t);
    expect(gl).toEqual({ output: 5, input: 5 });
    expect(vat.boxes.box1bDubaiVat).toBe(gl.output);
    expect(vat.boxes.box9ExpensesVat).toBe(gl.input);
    expect(vat.boxes.box1bDubaiAmount).toBe(100);
    expect(vat.boxes.box9ExpensesAmount).toBe(100);
  });
});
