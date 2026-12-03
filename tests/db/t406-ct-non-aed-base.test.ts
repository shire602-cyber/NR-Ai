/**
 * T-406: corporate tax is refused (409 CT_FUNCTIONAL_CURRENCY_NOT_AED) for a company whose base
 * currency is not AED, because the books are read in functional-currency fils with no AED
 * conversion. AED-base figures stay as before.
 */
import { describe, expect, it } from "vitest";
import { postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();
const FY2025 = { taxPeriodStart: "2025-01-01", taxPeriodEnd: "2025-12-31" };
const CODE = "CT_FUNCTIONAL_CURRENCY_NOT_AED";

async function tenantWithBooks(name: string): Promise<Tenant> {
  const t = await h.createTenant({ name });
  await postJournalEntry(t, {
    date: "2025-06-15",
    description: "Services",
    lines: [
      { code: "1040", debit: 1_000_000 },
      { code: "4020", credit: 1_000_000 },
    ],
  });
  await postJournalEntry(t, {
    date: "2025-07-10",
    description: "Rent",
    lines: [
      { code: "5010", debit: 400_000 },
      { code: "1020", credit: 400_000 },
    ],
  });
  return t;
}

async function setBase(t: Tenant, currency: string): Promise<void> {
  await h.sql(`UPDATE companies SET base_currency = $2 WHERE id = $1`, [t.company.id, currency]);
}

describe("T-406 corporate tax refuses a non-AED base currency", () => {
  it("AED control: create, compute and pull-from-books return the same figures as before", async () => {
    const t = await tenantWithBooks("CtAedControl");
    const created = await t.as.post(`/api/companies/${t.company.id}/corporate-tax/returns`, FY2025);
    expect(created.status, created.text).toBe(201);
    expect(created.body.totalRevenue).toBe(1_000_000);
    expect(created.body.totalExpenses).toBe(400_000);
    expect(created.body.taxableIncome).toBe(600_000);
    expect(created.body.taxPayable).toBe(20_250);
    const pulled = await t.as.post(
      `/api/corporate-tax/returns/${created.body.id}/pull-from-books`,
      {}
    );
    expect(pulled.status, pulled.text).toBe(200);
    expect(pulled.body.taxPayable).toBe(20_250);
    const calc = await t.as.get(
      `/api/companies/${t.company.id}/corporate-tax/calculate?periodStart=2025-01-01&periodEnd=2025-12-31`
    );
    expect(calc.status, calc.text).toBe(200);
    expect(calc.body.taxPayable).toBe(20_250);
  });

  it("a lower-case aed base currency is still accepted", async () => {
    const t = await tenantWithBooks("CtAedLower");
    await setBase(t, "aed");
    const created = await t.as.post(`/api/companies/${t.company.id}/corporate-tax/returns`, FY2025);
    expect(created.status, created.text).toBe(201);
    expect(created.body.taxPayable).toBe(20_250);
  });

  it("USD base: create, pull-from-books, compute, accrue and calculate answer 409", async () => {
    const t = await tenantWithBooks("CtUsd");
    const created = await t.as.post(`/api/companies/${t.company.id}/corporate-tax/returns`, FY2025);
    expect(created.status, created.text).toBe(201);
    const id = created.body.id as string;
    const computed = await t.as.post(`/api/corporate-tax/returns/${id}/compute`, {});
    expect(computed.status, computed.text).toBe(200);

    await setBase(t, "USD");

    const pull = await t.as.post(`/api/corporate-tax/returns/${id}/pull-from-books`, {});
    expect(pull.status, pull.text).toBe(409);
    expect(pull.body.code).toBe(CODE);

    const compute = await t.as.post(`/api/corporate-tax/returns/${id}/compute`, {});
    expect(compute.status, compute.text).toBe(409);
    expect(compute.body.code).toBe(CODE);

    const accrue = await t.as.post(`/api/corporate-tax/returns/${id}/accrue`, {});
    expect(accrue.status, accrue.text).toBe(409);
    expect(accrue.body.code).toBe(CODE);

    const calc = await t.as.get(
      `/api/companies/${t.company.id}/corporate-tax/calculate?periodStart=2025-01-01&periodEnd=2025-12-31`
    );
    expect(calc.status, calc.text).toBe(409);
    expect(calc.body.code).toBe(CODE);

    const before = await h.sql(
      `SELECT count(*)::int AS n FROM corporate_tax_returns WHERE company_id = $1`,
      [t.company.id]
    );
    const create = await t.as.post(`/api/companies/${t.company.id}/corporate-tax/returns`, {
      taxPeriodStart: "2026-01-01",
      taxPeriodEnd: "2026-12-31",
    });
    expect(create.status, create.text).toBe(409);
    expect(create.body.code).toBe(CODE);
    const after = await h.sql(
      `SELECT count(*)::int AS n FROM corporate_tax_returns WHERE company_id = $1`,
      [t.company.id]
    );
    expect(after[0].n).toBe(before[0].n);
  });
});
