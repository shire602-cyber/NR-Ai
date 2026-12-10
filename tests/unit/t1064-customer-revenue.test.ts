import { describe, expect, it } from "vitest";
import { prepareInvoiceStatusForExport } from "../../client/src/lib/export";
import {
  customerRevenueRows,
  netBaseAmount,
  roundMoney2,
} from "../../client/src/pages/reports/model/customerRevenue";
import type {
  CustomerRevenueRow,
  InvoiceReportRow,
} from "../../client/src/pages/reports/model/reportTypes";

function buildInvoice(overrides: Partial<InvoiceReportRow> = {}): InvoiceReportRow {
  return {
    id: "inv-1",
    number: "INV-0001",
    customerName: "Acme Trading LLC",
    date: "2026-06-15",
    dueDate: "2026-07-15",
    currency: "AED",
    baseCurrencyAmount: 105,
    total: 105,
    status: "sent",
    reminderCount: 0,
    lastReminderSentAt: null,
    invoiceType: "invoice",
    ...overrides,
  };
}

describe("T-1064: Revenue by customer (net of VAT)", () => {
  it("a. computes net of VAT revenue from subtotal and exchange rate", () => {
    const invoice = buildInvoice({
      id: "inv-a1",
      number: "INV-1001",
      customerName: "Acme Trading LLC",
      subtotal: 100,
      vatAmount: 5,
      total: 105,
      exchangeRate: 1,
      baseCurrencyAmount: 105,
      status: "sent",
      invoiceType: "invoice",
    });

    const rows: CustomerRevenueRow[] = customerRevenueRows([invoice]);
    expect(rows).toEqual([
      {
        customerName: "Acme Trading LLC",
        invoiceCount: 1,
        amountAed: 100,
      },
    ]);
    expect(rows[0].amountAed).not.toBe(105);
  });

  it("b. deducts credit notes using net (ex-VAT) amount", () => {
    const invoice = buildInvoice({
      id: "inv-b1",
      number: "INV-1002",
      customerName: "Acme Trading LLC",
      subtotal: 100,
      vatAmount: 5,
      total: 105,
      exchangeRate: 1,
      baseCurrencyAmount: 105,
      status: "sent",
      invoiceType: "invoice",
    });
    const creditNote = buildInvoice({
      id: "cn-b1",
      number: "CN-1002",
      customerName: "Acme Trading LLC",
      subtotal: -20,
      vatAmount: -1,
      total: -21,
      exchangeRate: 1,
      baseCurrencyAmount: -21,
      status: "sent",
      invoiceType: "credit_note",
    });

    const rows = customerRevenueRows([invoice, creditNote]);
    expect(rows).toEqual([
      {
        customerName: "Acme Trading LLC",
        invoiceCount: 2,
        amountAed: 80,
      },
    ]);
  });

  it("c. converts foreign-currency subtotal at invoice exchange rate (rounded to 2dp)", () => {
    const usdInvoice = buildInvoice({
      id: "inv-c1",
      number: "INV-1003",
      customerName: "Global Exports Ltd",
      currency: "USD",
      subtotal: 100,
      vatAmount: 5,
      total: 105,
      exchangeRate: 3.6725,
      baseCurrencyAmount: 385.61,
      status: "sent",
      invoiceType: "invoice",
    });

    expect(netBaseAmount(usdInvoice)).toBe(367.25);
    expect(customerRevenueRows([usdInvoice])).toEqual([
      {
        customerName: "Global Exports Ltd",
        invoiceCount: 1,
        amountAed: 367.25,
      },
    ]);
  });

  it("d. excludes draft, void and cancelled invoices and void credit notes", () => {
    const included = buildInvoice({
      id: "inv-d1",
      number: "INV-1004",
      customerName: "Acme Trading LLC",
      subtotal: 100,
      vatAmount: 5,
      total: 105,
      exchangeRate: 1,
      baseCurrencyAmount: 105,
      status: "sent",
      invoiceType: "invoice",
    });
    const draftInvoice = buildInvoice({
      id: "inv-d2",
      number: "INV-1005",
      customerName: "Acme Trading LLC",
      subtotal: 500,
      vatAmount: 25,
      total: 525,
      exchangeRate: 1,
      baseCurrencyAmount: 525,
      status: "draft",
      invoiceType: "invoice",
    });
    const voidInvoice = buildInvoice({
      id: "inv-d3",
      number: "INV-1006",
      customerName: "Acme Trading LLC",
      subtotal: 200,
      vatAmount: 10,
      total: 210,
      exchangeRate: 1,
      baseCurrencyAmount: 210,
      status: "void",
      invoiceType: "invoice",
    });
    const cancelledInvoice = buildInvoice({
      id: "inv-d4",
      number: "INV-1007",
      customerName: "Acme Trading LLC",
      subtotal: 300,
      vatAmount: 15,
      total: 315,
      exchangeRate: 1,
      baseCurrencyAmount: 315,
      status: "cancelled",
      invoiceType: "invoice",
    });
    const voidCreditNote = buildInvoice({
      id: "cn-d1",
      number: "CN-1007",
      customerName: "Acme Trading LLC",
      subtotal: -50,
      vatAmount: -2.5,
      total: -52.5,
      exchangeRate: 1,
      baseCurrencyAmount: -52.5,
      status: "void",
      invoiceType: "credit_note",
    });

    const rows = customerRevenueRows([
      included,
      draftInvoice,
      voidInvoice,
      cancelledInvoice,
      voidCreditNote,
    ]);
    expect(rows).toEqual([
      {
        customerName: "Acme Trading LLC",
        invoiceCount: 1,
        amountAed: 100,
      },
    ]);
  });

  it("e. sums each customer's included netBaseAmount values and sorts descending", () => {
    const docs: InvoiceReportRow[] = [
      buildInvoice({
        id: "inv-e1",
        number: "INV-2001",
        customerName: "Alpha LLC",
        subtotal: 200.1,
        vatAmount: 10.01,
        total: 210.11,
        exchangeRate: 1,
        baseCurrencyAmount: 210.11,
        status: "paid",
        invoiceType: "invoice",
      }),
      buildInvoice({
        id: "cn-e1",
        number: "CN-2001",
        customerName: "Alpha LLC",
        subtotal: -50.05,
        vatAmount: -2.5,
        total: -52.55,
        exchangeRate: 1,
        baseCurrencyAmount: -52.55,
        status: "sent",
        invoiceType: "credit_note",
      }),
      buildInvoice({
        id: "inv-e2",
        number: "INV-2002",
        customerName: "Beta FZE",
        currency: "USD",
        subtotal: 100,
        vatAmount: 5,
        total: 105,
        exchangeRate: 3.6725,
        baseCurrencyAmount: 385.61,
        status: "sent",
        invoiceType: "invoice",
      }),
      buildInvoice({
        id: "inv-e3",
        number: "INV-2003",
        customerName: "Beta FZE",
        subtotal: 132.75,
        vatAmount: 6.64,
        total: 139.39,
        exchangeRate: 1,
        baseCurrencyAmount: 139.39,
        status: "partial",
        invoiceType: "invoice",
      }),
      buildInvoice({
        id: "cn-e2",
        number: "CN-2002",
        customerName: "Beta FZE",
        subtotal: -40,
        vatAmount: -2,
        total: -42,
        exchangeRate: 1,
        baseCurrencyAmount: -42,
        status: "posted",
        invoiceType: "credit_note",
      }),
      buildInvoice({
        id: "inv-e4",
        number: "INV-2004",
        customerName: "Gamma Co",
        subtotal: 250.33,
        vatAmount: 12.52,
        total: 262.85,
        exchangeRate: 1,
        baseCurrencyAmount: 262.85,
        status: "sent",
        invoiceType: "invoice",
      }),
      buildInvoice({
        id: "inv-e5",
        number: "INV-2005",
        customerName: "Gamma Co",
        subtotal: 999,
        vatAmount: 49.95,
        total: 1048.95,
        exchangeRate: 1,
        baseCurrencyAmount: 1048.95,
        status: "draft",
        invoiceType: "invoice",
      }),
    ];

    const rows = customerRevenueRows(docs);
    expect(rows.map((row) => row.customerName)).toEqual(["Beta FZE", "Gamma Co", "Alpha LLC"]);
    expect(rows[0].amountAed).toBeGreaterThanOrEqual(rows[1].amountAed);
    expect(rows[1].amountAed).toBeGreaterThanOrEqual(rows[2].amountAed);

    const includedStatuses = new Set(["sent", "posted", "partial", "paid"]);
    for (const row of rows) {
      const customerDocs = docs.filter(
        (doc) => doc.customerName === row.customerName && includedStatuses.has(doc.status)
      );
      const expected = roundMoney2(customerDocs.reduce((sum, doc) => sum + netBaseAmount(doc), 0));
      expect(row.amountAed).toBeCloseTo(expected, 2);
    }

    expect(rows).toEqual([
      { customerName: "Beta FZE", invoiceCount: 3, amountAed: 460 },
      { customerName: "Gamma Co", invoiceCount: 1, amountAed: 250.33 },
      { customerName: "Alpha LLC", invoiceCount: 2, amountAed: 150.05 },
    ]);
  });

  it("f. falls back to VAT ratio when subtotal and exchangeRate are absent", () => {
    const legacyInvoice = buildInvoice({
      id: "inv-f1",
      number: "INV-3001",
      customerName: "Legacy Customer",
      total: 105,
      vatAmount: 5,
      baseCurrencyAmount: 105,
      status: "sent",
      invoiceType: "invoice",
    });

    expect(netBaseAmount(legacyInvoice)).toBe(100);
    expect(customerRevenueRows([legacyInvoice])).toEqual([
      {
        customerName: "Legacy Customer",
        invoiceCount: 1,
        amountAed: 100,
      },
    ]);

    const nullFieldsInvoice = buildInvoice({
      id: "inv-f2",
      number: "INV-3002",
      customerName: "Legacy Customer",
      subtotal: null,
      exchangeRate: null,
      total: 105,
      vatAmount: 5,
      baseCurrencyAmount: 105,
      status: "sent",
      invoiceType: "invoice",
    });
    expect(netBaseAmount(nullFieldsInvoice)).toBe(100);
  });

  it("g. exports the exact customer revenue amounts formatted to 2 decimal places", () => {
    const docs: InvoiceReportRow[] = [
      buildInvoice({
        id: "inv-g1",
        number: "INV-4001",
        customerName: "Global Exports Ltd",
        currency: "USD",
        subtotal: "100.00",
        vatAmount: "5.00",
        total: 105,
        exchangeRate: "3.6725",
        baseCurrencyAmount: 385.61,
        status: "sent",
        invoiceType: "invoice",
      }),
      buildInvoice({
        id: "inv-g2",
        number: "INV-4002",
        customerName: "Acme Trading LLC",
        subtotal: 100,
        vatAmount: 5,
        total: 105,
        exchangeRate: 1,
        baseCurrencyAmount: 105,
        status: "sent",
        invoiceType: "invoice",
      }),
      buildInvoice({
        id: "cn-g1",
        number: "CN-4002",
        customerName: "Acme Trading LLC",
        subtotal: -20,
        vatAmount: -1,
        total: -21,
        exchangeRate: 1,
        baseCurrencyAmount: -21,
        status: "sent",
        invoiceType: "credit_note",
      }),
    ];

    const screenRows = customerRevenueRows(docs);
    const sheets = prepareInvoiceStatusForExport({ customerRevenue: screenRows });
    const revenueSheet = sheets.find((sheet) => sheet.sheetName === "Revenue by Customer");

    expect(revenueSheet).toBeDefined();
    expect(revenueSheet?.columns).toContainEqual(
      expect.objectContaining({ key: "amountAed", header: "Value (AED)" })
    );
    expect(revenueSheet?.rows).toEqual(
      screenRows.map((row) => ({
        customerName: row.customerName,
        invoiceCount: row.invoiceCount,
        amountAed: row.amountAed.toFixed(2),
      }))
    );
  });

  it("rounds half away from zero and returns 0 for non-finite values", () => {
    expect(roundMoney2(1.125)).toBe(1.13);
    expect(roundMoney2(-1.125)).toBe(-1.13);
    expect(roundMoney2(Number.NaN)).toBe(0);
    expect(roundMoney2(Number.POSITIVE_INFINITY)).toBe(0);
    expect(roundMoney2(-0.001)).toBe(0);
  });
});
