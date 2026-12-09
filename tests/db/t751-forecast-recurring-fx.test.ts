/**
 * T-751: the cash forecast converts a recurring-invoice template in a foreign currency to AED
 * through fx.convert (tenant rate) instead of forecasting its face value as AED. A template with
 * no rate is left out and the forecast says so; it is never counted as AED.
 */
import { afterAll, describe, expect, it } from "vitest";
import { freezeTime, useHarness } from "./harness";

const h = useHarness();
const restore = freezeTime("2026-11-17T08:00:00Z");
afterAll(() => restore());

type Item = { kind: string; amount: number; sourceId?: string };

describe("T-751 recurring invoice currency in the cash forecast", () => {
  it("converts a USD template at the tenant rate and flags a template with no rate", async () => {
    const t = await h.createTenant({ name: "T751", planId: "professional" });
    const lines = JSON.stringify([{ description: "Retainer", quantity: 1, unitPrice: 1000 }]);
    const insert = async (currency: string) =>
      (
        await h.sql(
          `INSERT INTO recurring_invoices (company_id, customer_name, currency, frequency, start_date, next_run_date, lines_json)
           VALUES ($1,'Retainer Co',$2,'monthly','2026-11-01','2026-11-20',$3) RETURNING id`,
          [t.company.id, currency, lines]
        )
      )[0].id as string;
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
       VALUES ($1, 'USD', 'AED', 4, '2026-11-01', 'manual')`,
      [t.company.id]
    );
    const aedId = await insert("AED");
    const usdId = await insert("USD");
    const zzzId = await insert("ZZZ");

    const f = await t.as.get(`/api/companies/${t.company.id}/cashflow/forecast?days=90`);
    expect(f.status, f.text).toBe(200);
    const recurring = (f.body.items as Item[]).filter((i) => i.kind === "recurring_invoice");
    const amounts = (id: string) => recurring.filter((i) => i.sourceId === id).map((i) => i.amount);
    expect(amounts(aedId).length).toBeGreaterThan(0);
    expect(amounts(usdId).length).toBe(amounts(aedId).length);
    // Same template face value: USD is worth 4 AED each, AED is face value.
    expect(amounts(usdId)[0]).toBeCloseTo(amounts(aedId)[0] * 4, 2);
    expect(amounts(zzzId)).toHaveLength(0);
    const msg = f.body.assumptionMessages.find(
      (m: { key: string }) => m.key === "cashForecast.assumeRecurringNoRate"
    );
    expect(msg?.params.currencies).toBe("ZZZ");
    expect(msg?.params.base).toBe("AED");
  });

  it("converts to the company base currency: a USD-base company keeps USD and converts AED", async () => {
    const t = await h.createTenant({ name: "T751Usd", planId: "professional" });
    await h.sql(`UPDATE companies SET base_currency = 'USD' WHERE id = $1`, [t.company.id]);
    const lines = JSON.stringify([{ description: "Retainer", quantity: 1, unitPrice: 1000 }]);
    const insert = async (currency: string) =>
      (
        await h.sql(
          `INSERT INTO recurring_invoices (company_id, customer_name, currency, frequency, start_date, next_run_date, lines_json)
           VALUES ($1,'Retainer Co',$2,'monthly','2026-11-01','2026-11-20',$3) RETURNING id`,
          [t.company.id, currency, lines]
        )
      )[0].id as string;
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
       VALUES ($1, 'USD', 'AED', 4, '2026-11-01', 'manual')`,
      [t.company.id]
    );
    const usdId = await insert("USD");
    const aedId = await insert("AED");

    const f = await t.as.get(`/api/companies/${t.company.id}/cashflow/forecast?days=90`);
    expect(f.status, f.text).toBe(200);
    const recurring = (f.body.items as Item[]).filter((i) => i.kind === "recurring_invoice");
    const amounts = (id: string) => recurring.filter((i) => i.sourceId === id).map((i) => i.amount);
    expect(amounts(usdId).length).toBeGreaterThan(0);
    // A template in the base currency is not converted; an AED template is worth 1/4 USD per AED.
    expect(amounts(aedId)[0]).toBeCloseTo(amounts(usdId)[0] / 4, 2);
    expect(
      f.body.assumptionMessages.some(
        (m: { key: string }) => m.key === "cashForecast.assumeRecurringNoRate"
      )
    ).toBe(false);
  });
});
