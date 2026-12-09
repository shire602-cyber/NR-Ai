/**
 * T-2011: the scheduler converts a foreign-currency recurring invoice template to the company
 * base currency at the tenant rate, not to a literal AED. A missing rate keeps the retry path.
 */
import { afterAll, describe, expect, it } from "vitest";
import { dubaiToday } from "../helpers/dates";
import { freezeTime, useHarness } from "./harness";

const h = useHarness();
const restore = freezeTime("2026-11-20T06:00:00Z");
afterAll(() => restore());

async function addTemplate(companyId: string, currency: string) {
  const lines = JSON.stringify([{ description: "Retainer", quantity: 1, unitPrice: 1000 }]);
  return (
    await h.sql(
      `INSERT INTO recurring_invoices (company_id, customer_name, currency, frequency, start_date, next_run_date, lines_json)
       VALUES ($1,'Retainer Co',$2,'monthly','2026-11-01','2026-11-20',$3) RETURNING id`,
      [companyId, currency, lines]
    )
  )[0].id as string;
}

async function rate(companyId: string, from: string, to: string, r: number) {
  await h.sql(
    `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
     VALUES ($1,$2,$3,$4,$5,'manual')`,
    [companyId, from, to, r, dubaiToday()]
  );
}

async function tick() {
  const { generateDueRecurringInvoices } = await import("../../server/services/scheduler.service");
  return generateDueRecurringInvoices();
}

async function invoiceOf(templateId: string) {
  const rows = await h.sql(
    `SELECT i.currency, i.exchange_rate, i.total, i.base_currency_amount
       FROM invoices i JOIN recurring_invoices r ON r.last_generated_invoice_id = i.id
      WHERE r.id = $1`,
    [templateId]
  );
  return rows[0] as
    | { currency: string; exchange_rate: number; total: number; base_currency_amount: number }
    | undefined;
}

describe("T-2011 scheduler recurring invoice base currency", () => {
  it("USD-base company, EUR template: converts EUR to USD, not AED", async () => {
    const t = await h.createTenant({ name: "T2011Usd", planId: "professional" });
    await h.sql(`UPDATE companies SET base_currency = 'USD' WHERE id = $1`, [t.company.id]);
    await rate(t.company.id, "EUR", "USD", 1.25);
    await rate(t.company.id, "EUR", "AED", 4);
    const eur = await addTemplate(t.company.id, "EUR");
    await tick();
    const inv = await invoiceOf(eur);
    expect(inv).toBeDefined();
    expect(inv!.currency).toBe("EUR");
    expect(Number(inv!.exchange_rate)).toBeCloseTo(1.25, 6);
    expect(Number(inv!.base_currency_amount)).toBeCloseTo(Number(inv!.total) * 1.25, 2);

    // auto_issue defaults to true: the posted journal must be in USD base, not AED.
    const [tot] = await h.sql(
      `SELECT (COALESCE(SUM(jl.debit),0) - COALESCE(SUM(jl.credit),0))::text AS net
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = '1040'`,
      [t.company.id]
    );
    // 1000 EUR plus VAT, at 1.25 USD per EUR (AED rate 4 would give a different figure).
    expect(Number(tot.net)).toBeCloseTo(Number(inv!.total) * 1.25, 2);
    expect(Number(tot.net)).toBeGreaterThanOrEqual(1250);
  });

  it("USD-base company, AED template: converts AED to USD at the AED to USD rate", async () => {
    const t = await h.createTenant({ name: "T2011UsdAed", planId: "professional" });
    await h.sql(`UPDATE companies SET base_currency = 'USD' WHERE id = $1`, [t.company.id]);
    await rate(t.company.id, "AED", "USD", 0.2723);
    const aed = await addTemplate(t.company.id, "AED");
    await tick();
    const inv = await invoiceOf(aed);
    expect(inv).toBeDefined();
    expect(inv!.currency).toBe("AED");
    expect(Number(inv!.exchange_rate)).toBeCloseTo(0.2723, 6);
    expect(Number(inv!.base_currency_amount)).toBeCloseTo(Number(inv!.total) * 0.2723, 1);
    expect(Number(inv!.base_currency_amount)).not.toBeCloseTo(Number(inv!.total), 1);
  });

  it("USD-base company, USD template: rate 1 and base equals total", async () => {
    const t = await h.createTenant({ name: "T2011UsdUsd", planId: "professional" });
    await h.sql(`UPDATE companies SET base_currency = 'USD' WHERE id = $1`, [t.company.id]);
    const usd = await addTemplate(t.company.id, "USD");
    await tick();
    const inv = await invoiceOf(usd);
    expect(inv).toBeDefined();
    expect(Number(inv!.exchange_rate)).toBe(1);
    expect(Number(inv!.base_currency_amount)).toBeCloseTo(Number(inv!.total), 2);
  });

  it("USD-base company with no EUR to USD rate keeps the retry path", async () => {
    const t = await h.createTenant({ name: "T2011NoRate", planId: "professional" });
    await h.sql(`UPDATE companies SET base_currency = 'USD' WHERE id = $1`, [t.company.id]);
    await rate(t.company.id, "EUR", "AED", 4); // an AED rate must not be used
    const eur = await addTemplate(t.company.id, "EUR");
    await tick();
    expect(await invoiceOf(eur)).toBeUndefined();
    const row = (
      await h.sql(
        `SELECT last_run_status, last_run_message FROM recurring_invoices WHERE id = $1`,
        [eur]
      )
    )[0];
    expect(row.last_run_status).toBe("no_exchange_rate");
    expect(row.last_run_message).toContain("EUR→USD");
  });

  it("AED-base company is unchanged: USD template converts to AED, AED template at 1", async () => {
    const t = await h.createTenant({ name: "T2011Aed", planId: "professional" });
    await rate(t.company.id, "USD", "AED", 3.6725);
    const usd = await addTemplate(t.company.id, "USD");
    const aed = await addTemplate(t.company.id, "AED");
    await tick();
    const u = await invoiceOf(usd);
    expect(Number(u!.exchange_rate)).toBeCloseTo(3.6725, 6);
    expect(Number(u!.base_currency_amount)).toBeCloseTo(Number(u!.total) * 3.6725, 1);
    const a = await invoiceOf(aed);
    expect(Number(a!.exchange_rate)).toBe(1);
    expect(Number(a!.base_currency_amount)).toBeCloseTo(Number(a!.total), 2);
  });
});
