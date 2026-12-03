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

const ctEntries = (t: Tenant, source: string) =>
  h.sql<{ id: string }>(`SELECT id FROM journal_entries WHERE company_id = $1 AND source = $2`, [
    t.company.id,
    source,
  ]);

async function addMember(t: Tenant, name: string): Promise<Tenant> {
  const m = await h.createSecondTenant({ name });
  await h.sql(
    `INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'accountant')`,
    [t.company.id, m.user.id]
  );
  return m;
}

describe("T-406 legacy returns of a company whose base currency is no longer AED", () => {
  it("filing with postProvision, reviewing, accruing, PATCH and import are 409 and post nothing", async () => {
    const t = await tenantWithBooks("CtUsdLegacy");
    const reviewer = await addMember(t, "CtUsdLegacyReviewer");
    const created = await t.as.post(`/api/companies/${t.company.id}/corporate-tax/returns`, FY2025);
    expect(created.status, created.text).toBe(201);
    const base = `/api/corporate-tax/returns/${created.body.id}`;
    expect((await t.as.post(`${base}/transition`, { to: "computed" })).status).toBe(200);

    await setBase(t, "USD");

    const review = await reviewer.as.post(`${base}/transition`, { to: "reviewed" });
    expect(review.status, review.text).toBe(409);
    expect(review.body.code).toBe(CODE);

    const accrue = await t.as.post(`${base}/accrue`, {});
    expect(accrue.status, accrue.text).toBe(409);
    expect(accrue.body.code).toBe(CODE);
    expect(await ctEntries(t, "corporate_tax_accrual")).toHaveLength(0);

    const patch = await t.as.patch(base, { notes: "edit" });
    expect(patch.status, patch.text).toBe(409);
    expect(patch.body.code).toBe(CODE);

    const imp = await t.as.post(`${base}/import-file`, {
      fileName: "workpaper.xlsx",
      fileDataBase64: "AAAA",
    });
    expect(imp.status, imp.text).toBe(409);
    expect(imp.body.code).toBe(CODE);

    // Review under AED, then the base flips: filing must not post the provision.
    await setBase(t, "AED");
    expect((await reviewer.as.post(`${base}/transition`, { to: "reviewed" })).status).toBe(200);
    await setBase(t, "USD");
    const filed = await t.as.post(`${base}/transition`, {
      to: "filed",
      filingReference: "FTA-REF-406",
      postProvision: true,
    });
    expect(filed.status, filed.text).toBe(409);
    expect(filed.body.code).toBe(CODE);
    expect(await ctEntries(t, "corporate_tax")).toHaveLength(0);
    const row = await h.sql<{ status: string }>(
      `SELECT status FROM corporate_tax_returns WHERE id = $1`,
      [created.body.id]
    );
    expect(row[0].status).toBe("reviewed");
  });

  it("amend answers 409; the original stays filed with its provision intact", async () => {
    const t = await tenantWithBooks("CtUsdAmend");
    const reviewer = await addMember(t, "CtUsdAmendReviewer");
    const created = await t.as.post(`/api/companies/${t.company.id}/corporate-tax/returns`, FY2025);
    const base = `/api/corporate-tax/returns/${created.body.id}`;
    await t.as.post(`${base}/transition`, { to: "computed" });
    await reviewer.as.post(`${base}/transition`, { to: "reviewed" });
    const filed = await t.as.post(`${base}/transition`, {
      to: "filed",
      filingReference: "FTA-REF-407",
      postProvision: true,
    });
    expect(filed.status, filed.text).toBe(200);
    const provisionId = filed.body.provisionEntryId as string;
    expect(provisionId).toBeTruthy();

    await setBase(t, "USD");

    const amend = await t.as.post(`${base}/amend`, { reason: "Missed add-back" });
    expect(amend.status, amend.text).toBe(409);
    expect(amend.body.code).toBe(CODE);
    const rows = await h.sql<{
      status: string;
      provision_entry_id: string | null;
      reversal: string | null;
    }>(
      `SELECT status, provision_entry_id, provision_reversal_entry_id AS reversal
         FROM corporate_tax_returns WHERE company_id = $1`,
      [t.company.id]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].status).toBe("filed");
    expect(rows[0].provision_entry_id).toBe(provisionId);
    expect(rows[0].reversal).toBeNull();
    expect(await ctEntries(t, "corporate_tax")).toHaveLength(1);
  });
});

describe("T-406 deferred tax on a non-AED base", () => {
  it("post and preview answer 409 and create no journal, adjustment row or account", async () => {
    const t = await tenantWithBooks("CtUsdDeferred");
    const created = await t.as.post(`/api/companies/${t.company.id}/corporate-tax/returns`, FY2025);
    expect(created.status, created.text).toBe(201);
    await setBase(t, "USD");
    const countAccounts = async () =>
      (
        await h.sql<{ n: number }>(
          `SELECT count(*)::int AS n FROM accounts WHERE company_id = $1`,
          [t.company.id]
        )
      )[0].n;
    const accountsBefore = await countAccounts();
    const url = `/api/companies/${t.company.id}/corporate-tax/deferred-tax`;
    const direct = { asOf: "2025-12-31", closingAsset: 5000, closingLiability: 2000 };
    for (const body of [direct, { asOf: "2025-12-31", fromReturnId: created.body.id }]) {
      const res = await t.as.post(url, body);
      expect(res.status, res.text).toBe(409);
      expect(res.body.code).toBe(CODE);
    }
    const preview = await t.as.post(`${url}/preview`, direct);
    expect(preview.status, preview.text).toBe(409);
    expect(preview.body.code).toBe(CODE);
    expect(await ctEntries(t, "deferred_tax")).toHaveLength(0);
    const adj = await h.sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM deferred_tax_adjustments WHERE company_id = $1`,
      [t.company.id]
    );
    expect(adj[0].n).toBe(0);
    expect(await countAccounts()).toBe(accountsBefore);
  });
});
