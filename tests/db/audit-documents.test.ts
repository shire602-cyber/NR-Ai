import { expect, it } from "vitest";
import { useHarness } from "./harness";
import { all, attr, first, parseXml, text } from "../../server/services/einvoice/dom";
import { dubaiIso, dubaiToday } from "../helpers/dates";

const h = useHarness();

it("exports UAE tax in AED for an invoice issued in the company's USD functional currency", async () => {
  const seller = await h.createTenant({
    companyColumns: {
      base_currency: "USD",
      trn_vat_number: "100123456700003",
      legal_name: "Dollar Trading LLC",
      address_street: "Office 12, Sheikh Zayed Road",
      address_city: "Dubai",
      address_country: "AE",
      emirate: "dubai",
      trade_licence_no: "CN-1234567",
      trade_licence_authority: "Dubai Department of Economy and Tourism",
    },
  });
  const api = `/api/companies/${seller.company.id}`;
  const date = dubaiToday();
  const rate = await seller.as.post(`${api}/exchange-rates`, {
    fromCurrency: "AED",
    rate: 0.25,
    effectiveDate: date,
  });
  expect(rate.status, rate.text).toBe(201);
  const contact = await seller.as.post(`${api}/customer-contacts`, {
    name: "Gulf Trading LLC",
    trnNumber: "100765432100003",
    address: "Building 7, Internet City",
    city: "Dubai",
    emirate: "dubai",
    country: "AE",
  });
  expect(contact.status, contact.text).toBeLessThan(300);
  const invoice = await seller.as.post(`${api}/invoices`, {
    customerName: contact.body.name,
    customerTrn: "100765432100003",
    contactId: contact.body.id,
    date,
    paymentTerms: "net30",
    currency: "USD",
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(invoice.status, invoice.text).toBe(200);
  expect(Number(invoice.body.exchangeRate)).toBe(1);
  expect(Number(invoice.body.vatAmount)).toBe(50);
  const path = `/api/invoices/${invoice.body.id}`;
  const issued = await seller.as.patch(`${path}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  const generated = await seller.as.post(`${path}/generate-einvoice`, {});
  expect(generated.status, generated.text).toBe(200);
  const download = await seller.as.get(`${path}/einvoice-xml`);
  expect(download.status, download.text).toBe(200);
  const root = parseXml(download.text).documentElement;
  const tax = all(root, "cac:TaxTotal/cbc:TaxAmount").map((amount) => [
    attr(amount, "currencyID"),
    text(amount),
  ]);
  expect(tax).toEqual([
    ["USD", "50.00"],
    ["AED", "200.00"],
  ]);
  expect(Number(text(first(root, "cac:TaxExchangeRate/cbc:CalculationRate")))).toBe(4);
});

it("[PR174][T-201b] books an AED-ledger sale at the official rate of the earlier supply date", async () => {
  const seller = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100123456700003",
      legal_name: "Dirham Trading LLC",
      address_street: "Office 12, Sheikh Zayed Road",
      address_city: "Dubai",
      address_country: "AE",
      emirate: "dubai",
      trade_licence_no: "CN-1234567",
      trade_licence_authority: "Dubai Department of Economy and Tourism",
    },
  });
  const api = `/api/companies/${seller.company.id}`;
  const day = (offset: number) => dubaiIso(new Date(Date.now() + offset * 86_400_000));
  // The official CBUAE row at the tax point (the supply date, day -9); the company's own manual
  // rows below (4 on day -10, 4.2 today) must not override it at issue.
  await h.sql(
    `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
     VALUES (NULL, 'EUR', 'AED', 4, $1, 'cbuae')`,
    [day(-10)]
  );
  for (const [rate, effectiveDate] of [
    [4.1, day(-10)],
    [4.2, day(0)],
  ] as const) {
    const saved = await seller.as.post(`${api}/exchange-rates`, {
      fromCurrency: "EUR",
      rate,
      effectiveDate,
    });
    expect(saved.status, saved.text).toBe(201);
  }
  const contact = await seller.as.post(`${api}/customer-contacts`, {
    name: "Gulf Trading LLC",
    trnNumber: "100765432100003",
    address: "Building 7, Internet City",
    city: "Dubai",
    emirate: "dubai",
    country: "AE",
  });
  expect(contact.status, contact.text).toBeLessThan(300);
  const invoice = await seller.as.post(`${api}/invoices`, {
    customerName: contact.body.name,
    customerTrn: "100765432100003",
    contactId: contact.body.id,
    date: day(0),
    paymentTerms: "net30",
    currency: "EUR",
    lines: [{ description: "Supplies", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(invoice.status, invoice.text).toBe(200);
  expect(Number(invoice.body.exchangeRate)).toBe(4.2);
  await h.sql("UPDATE invoices SET supply_date = $1 WHERE id = $2", [day(-9), invoice.body.id]);
  const path = `/api/invoices/${invoice.body.id}`;
  const issued = await seller.as.patch(`${path}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  const generated = await seller.as.post(`${path}/generate-einvoice`, {});
  expect(generated.status, generated.text).toBe(200);
  const download = await seller.as.get(`${path}/einvoice-xml`);
  expect(download.status, download.text).toBe(200);
  const root = parseXml(download.text).documentElement;
  expect(
    all(root, "cac:TaxTotal/cbc:TaxAmount").map((amount) => [
      attr(amount, "currencyID"),
      text(amount),
    ])
  ).toEqual([
    ["EUR", "50.00"],
    ["AED", "200.00"],
  ]);
  expect(Number(text(first(root, "cac:TaxExchangeRate/cbc:CalculationRate")))).toBe(4);
  // The booked rate on the row became the official 4 at issue (the typed draft rate was 4.2).
  const booked = await h.sql<{ exchange_rate: string; base_currency_amount: string }>(
    "SELECT exchange_rate::text, base_currency_amount::text FROM invoices WHERE id = $1",
    [invoice.body.id]
  );
  expect(Number(booked[0].exchange_rate)).toBe(4);
  expect(Number(booked[0].base_currency_amount)).toBe(4200);

  // A full credit dated today follows the rate the original's XML recorded (4), so the credited
  // VAT equals the sale's AED 200 and the journal exactly.
  const credit = await seller.as.post(`${api}/invoices/${invoice.body.id}/credit-note`, {
    date: day(0),
  });
  expect(credit.status, credit.text).toBe(201);
  expect(Number(credit.body.exchangeRate)).toBe(4);
  const creditPath = `/api/invoices/${credit.body.id}`;
  // The rate table changes after the sale was exported: the credit must still follow the rate
  // the original's XML recorded, not a fresh lookup (which would now be double).
  await h.sql("UPDATE exchange_rates SET rate = rate * 2 WHERE company_id = $1", [
    seller.company.id,
  ]);
  const creditPreflight = await seller.as.get(`${creditPath}/einvoice/validate`);
  expect(creditPreflight.status, creditPreflight.text).toBe(200);
  expect(creditPreflight.body.applicable).toBe(true);
  expect(creditPreflight.body.valid, creditPreflight.text).toBe(true);
  expect(creditPreflight.body.taxExchangeRate).toEqual({ rate: "4", source: "original_xml" });
  const creditGenerated = await seller.as.post(`${creditPath}/generate-einvoice`, {});
  expect(creditGenerated.status, creditGenerated.text).toBe(200);
  const creditDownload = await seller.as.get(`${creditPath}/einvoice-xml`);
  expect(creditDownload.status, creditDownload.text).toBe(200);
  const creditRoot = parseXml(creditDownload.text).documentElement;
  expect(
    all(creditRoot, "cac:TaxTotal/cbc:TaxAmount").map((amount) => [
      attr(amount, "currencyID"),
      text(amount),
    ])
  ).toEqual([
    ["EUR", "50.00"],
    ["AED", "200.00"],
  ]);
  expect(Number(text(first(creditRoot, "cac:TaxExchangeRate/cbc:CalculationRate")))).toBe(4);
  // The journal reverses output VAT at the booked rate: 50 EUR x 4 = AED 200, equal to the XML.
  const journalVat = await h.sql(
    `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::float8 AS vat
       FROM journal_entries je
       JOIN journal_lines jl ON jl.entry_id = je.id
       JOIN accounts a ON a.id = jl.account_id AND a.company_id = je.company_id AND a.is_vat_account
      WHERE je.company_id = $1 AND je.source = 'invoice' AND je.source_id = $2
        AND je.status = 'posted'`,
    [seller.company.id, credit.body.id]
  );
  expect(Math.abs(journalVat[0].vat)).toBeCloseTo(200, 2);
});

it("[PR174] exports an AED-ledger foreign invoice at its stored manual rate when no rate table entry exists", async () => {
  const seller = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100123456700003",
      legal_name: "Dirham Trading LLC",
      address_street: "Office 12, Sheikh Zayed Road",
      address_city: "Dubai",
      address_country: "AE",
      emirate: "dubai",
      trade_licence_no: "CN-1234567",
      trade_licence_authority: "Dubai Department of Economy and Tourism",
    },
  });
  const api = `/api/companies/${seller.company.id}`;
  const date = dubaiToday();
  const contact = await seller.as.post(`${api}/customer-contacts`, {
    name: "Gulf Trading LLC",
    trnNumber: "100765432100003",
    address: "Building 7, Internet City",
    city: "Dubai",
    emirate: "dubai",
    country: "AE",
  });
  expect(contact.status, contact.text).toBeLessThan(300);
  const invoice = await seller.as.post(`${api}/invoices`, {
    customerName: contact.body.name,
    customerTrn: "100765432100003",
    contactId: contact.body.id,
    date,
    paymentTerms: "net30",
    currency: "CHF",
    exchangeRate: 4.5,
    lines: [{ description: "Supplies", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(invoice.status, invoice.text).toBe(200);
  // The rate table is empty for CHF, so the row's own manual rate is the document-to-AED rate.
  const rows = await h.sql("SELECT count(*)::int AS n FROM exchange_rates WHERE company_id = $1", [
    seller.company.id,
  ]);
  expect(rows[0].n).toBe(0);
  const path = `/api/invoices/${invoice.body.id}`;
  const issued = await seller.as.patch(`${path}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  const preflight = await seller.as.get(`${path}/einvoice/validate`);
  expect(preflight.status, preflight.text).toBe(200);
  expect(JSON.stringify(preflight.body)).not.toContain("EINVOICE_EXCHANGE_RATE_INVALID");
  expect(preflight.body.applicable).toBe(true);
  expect(preflight.body.valid, preflight.text).toBe(true);
  expect(preflight.body.taxExchangeRate).toEqual({ rate: "4.5", source: "booked" });
  const generated = await seller.as.post(`${path}/generate-einvoice`, {});
  expect(generated.status, generated.text).toBe(200);
  const download = await seller.as.get(`${path}/einvoice-xml`);
  const root = parseXml(download.text).documentElement;
  expect(Number(text(first(root, "cac:TaxExchangeRate/cbc:CalculationRate")))).toBe(4.5);
  expect(
    all(root, "cac:TaxTotal/cbc:TaxAmount").map((amount) => [
      attr(amount, "currencyID"),
      text(amount),
    ])
  ).toEqual([
    ["CHF", "50.00"],
    ["AED", "225.00"],
  ]);
});
