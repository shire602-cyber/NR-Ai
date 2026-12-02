/**
 * [T-201b] UAE VAT Law Art 69: at issue, the booked exchange rate of an AED-base foreign-currency
 * sale becomes the official (CBUAE / FTA / peg) system rate at the tax point, so the journal,
 * VAT 201 and the e-invoice XML share it. A company's own manual rate row never overrides it; with
 * no official rate (none, stale, or only manual) the typed draft rate stands.
 *
 * The file's tenants share one database and the official rows are system-wide, so each test uses
 * its own currency.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiIso, dubaiToday } from "../helpers/dates";

const h = useHarness();
const today = () => dubaiToday();
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));

async function newTenant(): Promise<Tenant> {
  return h.createTenant({
    companyColumns: {
      trn_vat_number: "100123456700003",
      legal_name: "Pearl Trading L.L.C.",
      address_street: "Office 1204, Al Saqr Tower",
      address_city: "Dubai",
      address_country: "AE",
      emirate: "dubai",
      trade_licence_no: "CN-1234567",
      trade_licence_authority: "Dubai Department of Economy and Tourism",
    },
  });
}

async function systemRate(currency: string, rate: number, date: string, source = "cbuae") {
  await h.sql(
    `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
     VALUES (NULL, $1, 'AED', $2, $3, $4)`,
    [currency, rate, date, source]
  );
}

async function draft(t: Tenant, currency: string, typedRate: number) {
  const contact = await t.as.post(`/api/companies/${t.company.id}/customer-contacts`, {
    name: "Acme Gulf FZ-LLC",
    trnNumber: "100765432100003",
    address: "Building 7, Dubai Internet City",
    city: "Dubai",
    emirate: "dubai",
    country: "AE",
  });
  expect(contact.status, contact.text).toBeLessThan(300);
  const created = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Acme Gulf FZ-LLC",
    customerTrn: "100765432100003",
    contactId: contact.body.id,
    date: today(),
    paymentTerms: "net30",
    currency,
    exchangeRate: typedRate,
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Widgets", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(created.status, created.text).toBe(200);
  return created.body.id as string;
}

async function issue(t: Tenant, id: string) {
  const issued = await t.as.patch(`/api/invoices/${id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
}

async function row(id: string) {
  const [r] = await h.sql<{ exchange_rate: string; base_currency_amount: string }>(
    "SELECT exchange_rate::text, base_currency_amount::text FROM invoices WHERE id = $1",
    [id]
  );
  return { rate: Number(r.exchange_rate), base: Number(r.base_currency_amount) };
}

async function booked(t: Tenant, currency: string, typed: number) {
  const inv = await draft(t, currency, typed);
  await issue(t, inv);
  return { id: inv, ...(await row(inv)) };
}

/** AED taken by the journal's output VAT lines for one document (fils). */
async function glVatFils(t: Tenant, sourceId: string) {
  const [r] = await h.sql<{ v: string }>(
    `SELECT COALESCE(SUM(jl.credit - jl.debit), 0)::text AS v
       FROM journal_entries je JOIN journal_lines jl ON jl.entry_id = je.id
       JOIN accounts a ON a.id = jl.account_id AND a.company_id = je.company_id AND a.is_vat_account
      WHERE je.company_id = $1 AND je.status = 'posted' AND je.source_id = $2`,
    [t.company.id, sourceId]
  );
  return Math.round(Number(r.v) * 100);
}

describe("[T-201b] the booked rate at issue is the official tax-point rate", () => {
  it("a typed USD 3.67 with no table row is issued at the 3.6725 peg", async () => {
    await h.sql(`DELETE FROM exchange_rates WHERE company_id IS NULL AND base_currency = 'USD'`);
    const t = await newTenant();
    const r = await booked(t, "USD", 3.67);
    expect(r.rate).toBe(3.6725);
    expect(r.base).toBe(3856.13);
    expect(await glVatFils(t, r.id)).toBe(Math.round(5000 * 3.6725));
  });

  it("a typed CHF 4.5 with no table row stays 4.5", async () => {
    const t = await newTenant();
    const r = await booked(t, "CHF", 4.5);
    expect(r.rate).toBe(4.5);
    expect(r.base).toBeCloseTo(1050 * 4.5, 2);
  });

  it("a company manual rate row does not override the official rate", async () => {
    await systemRate("GBP", 4.6, today());
    const t = await newTenant();
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
       VALUES ($1, 'GBP', 'AED', 5.0, $2, 'manual')`,
      [t.company.id, today()]
    );
    const r = await booked(t, "GBP", 4.9);
    expect(r.rate).toBe(4.6);
    expect(r.base).toBeCloseTo(1050 * 4.6, 2);
  });

  it("only a company manual row (no official one) keeps the typed rate", async () => {
    const t = await newTenant();
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
       VALUES ($1, 'NOK', 'AED', 0.35, $2, 'manual')`,
      [t.company.id, today()]
    );
    const r = await booked(t, "NOK", 0.34);
    expect(r.rate).toBe(0.34);
  });

  it("a stale official row (over 7 days) keeps the typed rate", async () => {
    await systemRate("AUD", 2.4, daysAgo(20));
    const t = await newTenant();
    const r = await booked(t, "AUD", 2.5);
    expect(r.rate).toBe(2.5);
    expect(r.base).toBeCloseTo(1050 * 2.5, 2);
  });

  it("a system row from a non-official source (manual, api) is not used", async () => {
    await systemRate("SEK", 0.36, today(), "manual");
    await systemRate("DKK", 0.53, today(), "api");
    const t = await newTenant();
    expect((await booked(t, "SEK", 0.35)).rate).toBe(0.35);
    expect((await booked(t, "DKK", 0.52)).rate).toBe(0.52);
  });

  it("re-issue and replay do not change the rate", async () => {
    await systemRate("CAD", 2.7, today());
    const t = await newTenant();
    const r = await booked(t, "CAD", 2.6);
    expect(r.rate).toBe(2.7);
    // The table moves after issue; a second issue request is an idempotent replay.
    await h.sql(
      `UPDATE exchange_rates SET rate = 2.9 WHERE company_id IS NULL AND base_currency = 'CAD'`
    );
    await t.as.patch(`/api/invoices/${r.id}/status`, { status: "sent" });
    const { issueInvoice } = await import("../../server/services/invoice-posting.service");
    const again = await issueInvoice(r.id, t.company.id, t.user.id, "sent");
    expect(again.alreadyIssued).toBe(true);
    expect((await row(r.id)).rate).toBe(2.7);
    const entries = await h.sql(
      `SELECT id FROM journal_entries WHERE company_id = $1 AND source_id = $2 AND status = 'posted'`,
      [t.company.id, r.id]
    );
    expect(entries).toHaveLength(1);
  });

  it("a foreign-currency cash sale books no realised FX line", async () => {
    await systemRate("NZD", 2.25, today());
    const t = await newTenant();
    const bank = await t.as.post(`/api/companies/${t.company.id}/bank-accounts`, {
      nameEn: "Bank",
      bankName: "Bank",
    });
    expect(bank.status, bank.text).toBe(201);
    const sale = await t.as.post(`/api/companies/${t.company.id}/cash-sales`, {
      date: today(),
      customerName: "Walk-in",
      currency: "NZD",
      exchangeRate: 2.2,
      placeOfSupplyEmirate: "dubai",
      lines: [{ description: "Sale", quantity: 1, unitPrice: 1000, vatRate: 5 }],
      paymentAccountId: bank.body.glAccountId,
    });
    expect(sale.status, sale.text).toBe(201);
    expect((await row(sale.body.id)).rate).toBe(2.25);
    const fx = await h.sql(
      `SELECT a.code, a.name_en FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.company_id = $1 AND je.status = 'posted'
          AND (a.name_en ILIKE '%exchange%' OR a.name_en ILIKE '%FX%')`,
      [t.company.id]
    );
    expect(fx).toEqual([]);
    // Receivable cleared exactly: the payment used the issue rate.
    const open = await h.sql<{ s: string }>(
      `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::text AS s FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = '1040'`,
      [t.company.id]
    );
    expect(Number(open[0].s)).toBe(0);
  });

  it("a credit note whose original has no XML reports original_booked; a debit note reports booked", async () => {
    await systemRate("JPY", 0.025, today());
    const t = await newTenant();
    const r = await booked(t, "JPY", 0.024);
    expect(r.rate).toBe(0.025);
    const credit = await t.as.post(`/api/companies/${t.company.id}/invoices/${r.id}/credit-note`, {
      reason: "Full credit",
    });
    expect(credit.status, credit.text).toBe(201);
    const creditPreflight = await t.as.get(`/api/invoices/${credit.body.id}/einvoice/validate`);
    expect(creditPreflight.status, creditPreflight.text).toBe(200);
    expect(creditPreflight.body.taxExchangeRate).toEqual({
      rate: "0.025",
      source: "original_booked",
    });
    const debit = await t.as.post(`/api/companies/${t.company.id}/invoices/${r.id}/debit-note`, {
      reason: "Extra freight",
      lines: [{ description: "Freight", quantity: 1, unitPrice: 100, vatRate: 5 }],
    });
    expect(debit.status, debit.text).toBeLessThan(300);
    const debitPreflight = await t.as.get(`/api/invoices/${debit.body.id}/einvoice/validate`);
    expect(debitPreflight.status, debitPreflight.text).toBe(200);
    expect(debitPreflight.body.taxExchangeRate).toEqual({ rate: "0.025", source: "booked" });
  });
});
