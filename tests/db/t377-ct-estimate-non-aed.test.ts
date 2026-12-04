/**
 * T-377: corporate-tax ESTIMATE figures (dashboard, cash-flow forecast) are null for a company
 * whose base currency is not AED, with a note naming the currency; legacy CSV headers and the
 * comparison reportCurrency use the company's base currency. AED-base figures are unchanged.
 */
import { afterAll, describe, expect, it } from "vitest";
import { freezeTime, postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();
const restore = freezeTime("2026-11-17T08:00:00Z");
afterAll(() => restore());

async function seed(name: string, base: string): Promise<Tenant> {
  const t = await h.createTenant({ name, planId: "professional" });
  await postJournalEntry(t, {
    date: "2026-03-31",
    lines: [
      { code: "1020", debit: 1_000_000 },
      { code: "4020", credit: 1_000_000 },
    ],
  });
  await postJournalEntry(t, {
    date: "2026-03-31",
    lines: [
      { code: "5020", debit: 345_000 },
      { code: "1020", credit: 345_000 },
    ],
  });
  await h.sql(
    `INSERT INTO compliance_calendar (company_id, event_type, description, event_date, status)
     VALUES ($1, 'corporate_tax', 'CT return due', '2026-12-15T08:00:00Z', 'upcoming')`,
    [t.company.id]
  );
  await h.sql(`UPDATE companies SET base_currency = $2 WHERE id = $1`, [t.company.id, base]);
  return t;
}

describe("T-377 CT estimates for a non-AED base currency", () => {
  it("AED control: dashboard and forecast keep their numbers", async () => {
    const t = await seed("T377Aed", "AED");
    const d = await t.as.get(`/api/companies/${t.company.id}/dashboard/stats`);
    expect(d.status, d.text).toBe(200);
    expect(d.body.reportCurrency).toBe("AED");
    expect(d.body.corporateTax.estimatedLiability).toBe(25_200);
    expect(d.body.corporateTax.taxableIncome).toBe(655_000);
    expect(d.body.corporateTax.estimateUnavailable).toBeNull();
    const f = await t.as.get(`/api/companies/${t.company.id}/cashflow/forecast?days=90`);
    expect(f.status, f.text).toBe(200);
    const ct = f.body.items.filter((i: { kind: string }) => i.kind === "corporate_tax");
    expect(ct).toHaveLength(1);
    expect(ct[0].amount).toBe(-25_200);
    expect(
      f.body.assumptionMessages.some(
        (m: { key: string }) => m.key === "cashForecast.assumeCtNeedsAed"
      )
    ).toBe(false);
  });

  it("USD base: dashboard estimate is null with the unavailable marker", async () => {
    const t = await seed("T377Usd", "USD");
    const d = await t.as.get(`/api/companies/${t.company.id}/dashboard/stats`);
    expect(d.status, d.text).toBe(200);
    expect(d.body.reportCurrency).toBe("USD");
    expect(d.body.corporateTax.estimatedLiability).toBeNull();
    expect(d.body.corporateTax.taxableIncome).toBeNull();
    expect(d.body.corporateTax.estimateUnavailable).toEqual({
      code: "CT_FUNCTIONAL_CURRENCY_NOT_AED",
      baseCurrency: "USD",
    });
  });

  it("USD base: forecast projects no CT outflow and says why", async () => {
    const t = await seed("T377UsdFc", "USD");
    const f = await t.as.get(`/api/companies/${t.company.id}/cashflow/forecast?days=90`);
    expect(f.status, f.text).toBe(200);
    expect(f.body.items.filter((i: { kind: string }) => i.kind === "corporate_tax")).toHaveLength(
      0
    );
    const msg = f.body.assumptionMessages.find(
      (m: { key: string }) => m.key === "cashForecast.assumeCtNeedsAed"
    );
    expect(msg?.params.currency).toBe("USD");
    expect(f.body.assumptions.join(" ")).toContain(
      "Corporate tax estimates need AED figures; this company's books are in USD"
    );
  });

  it("legacy CSV headers and comparison currency use the base currency", async () => {
    const usd = await seed("T377UsdCsv", "USD");
    const aed = await seed("T377AedCsv", "AED");
    const q = "from=2026-01-01&to=2026-11-17&format=csv";
    const c = (t: Tenant) => `/api/companies/${t.company.id}/reports`;
    const pl = await usd.as.get(`${c(usd)}/profit-loss?${q}`);
    expect(pl.status, pl.text).toBe(200);
    expect(pl.text).toContain("Amount (USD)");
    expect(pl.text).not.toContain("(AED)");
    const ar = await usd.as.get(`${c(usd)}/aged-receivables?asOf=2026-11-17&format=csv`);
    expect(ar.status, ar.text).toBe(200);
    expect(ar.text).toContain("Total (USD)");
    const bs = await usd.as.get(`${c(usd)}/balance-sheet?asOf=2026-11-17&format=csv`);
    expect(bs.status, bs.text).toBe(200);
    expect(bs.text).toContain("Amount (USD)");
    const plAed = await aed.as.get(`${c(aed)}/profit-loss?${q}`);
    expect(plAed.text).toContain("Amount (AED)");
    const cmp = await usd.as.get(
      `/api/companies/${usd.company.id}/reports/comparison?from=2026-04-01&to=2026-06-30`
    );
    expect(cmp.status, cmp.text).toBe(200);
    expect(cmp.body.reportCurrency).toBe("USD");
  });
});
