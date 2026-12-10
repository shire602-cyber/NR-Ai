/**
 * T-1080: "Make recurring" and editing a template must keep every line field the editor does not
 * show (line discount, product, cost centre, income account, profit-margin scheme, supply type),
 * the editor's cycle total must be the amount the server bills, and saving a template unedited
 * must store the same lines. An invoice with a document-level discount or reverse charge is
 * refused (a template has nowhere to keep them).
 */
import { describe, expect, it } from "vitest";
import { createRecurringInvoiceSchema } from "../../shared/validators/quotes";
import { canonicalTemplateLines } from "../../server/routes/recurring-invoices.routes";
import { newRefsOnly } from "../../server/services/recurring-line-refs";
import { prepareSalesLines } from "../../server/services/invoice-lifecycle";
import { computeInvoiceFormTotals } from "../../client/src/lib/invoice-totals";
import {
  recurringBlockReason,
  recurringLinePayload,
  toFormLine,
  totalsLine,
} from "../../client/src/lib/recurring-lines";

const UUID_P = "11111111-1111-4111-8111-111111111111";
const UUID_C = "22222222-2222-4222-8222-222222222222";
const UUID_A = "33333333-3333-4333-8333-333333333333";

/** Lines as GET /api/invoices/:id returns them (numeric strings, nulls for absent fields). */
const invoiceLines = [
  {
    description: "Retainer",
    quantity: 1,
    unitPrice: "1050.00",
    vatRate: "0.05",
    vatSupplyType: "standard_rated",
    discountType: "percent",
    discountValue: "20",
    productId: null,
    costCenterId: null,
    revenueAccountId: null,
    marginScheme: false,
    marginPurchaseCost: null,
  },
  {
    description: "Widget",
    quantity: 3,
    unitPrice: "33.33",
    vatRate: "0.05",
    vatSupplyType: "standard_rated",
    discountType: "amount",
    discountValue: "7.5",
    productId: UUID_P,
    costCenterId: UUID_C,
    revenueAccountId: UUID_A,
    marginScheme: false,
    marginPurchaseCost: null,
  },
  {
    description: "Zero",
    quantity: 2,
    unitPrice: "10.00",
    vatRate: "0",
    vatSupplyType: "zero_rated",
    discountType: "percent",
    discountValue: "0",
    marginScheme: false,
  },
  {
    description: "Exempt",
    quantity: 1,
    unitPrice: "99.99",
    vatRate: "0",
    vatSupplyType: "exempt",
    discountType: null,
    discountValue: null,
  },
  {
    description: "Out of scope",
    quantity: 1,
    unitPrice: "40.00",
    vatRate: "0",
    vatSupplyType: "out_of_scope",
  },
  {
    description: "Used car",
    quantity: 1,
    unitPrice: "21000.00",
    vatRate: "0.05",
    vatSupplyType: "standard_rated",
    marginScheme: true,
    marginPurchaseCost: "18000.00",
  },
];

const payloadOf = (lines: unknown[]) => lines.map((l) => recurringLinePayload(toFormLine(l)));

describe("T-1080 recurring template lines", () => {
  it("the save payload carries every source line field", () => {
    const p = payloadOf(invoiceLines);
    expect(p[0]).toMatchObject({ discountType: "percent", discountValue: 20, unitPrice: 1050 });
    expect(p[1]).toMatchObject({
      discountType: "amount",
      discountValue: 7.5,
      productId: UUID_P,
      costCenterId: UUID_C,
      revenueAccountId: UUID_A,
    });
    expect(p[2]).toMatchObject({
      vatSupplyType: "zero_rated",
      discountType: "percent",
      discountValue: 0,
    });
    expect(p[3]).toMatchObject({ vatSupplyType: "exempt", vatRate: 0 });
    expect(p[4]).toMatchObject({ vatSupplyType: "out_of_scope", vatRate: 0 });
    expect(p[5]).toMatchObject({ marginScheme: true, marginPurchaseCost: 18000 });
  });

  it("the strict server body accepts the payload and stores it canonically", () => {
    const body = createRecurringInvoiceSchema.parse({
      customerName: "Acme",
      frequency: "monthly",
      startDate: "2031-01-15",
      lines: payloadOf(invoiceLines),
    });
    const stored = JSON.parse(canonicalTemplateLines(body.lines));
    expect(stored[0]).toMatchObject({ discountType: "percent", discountValue: 20 });
    expect(stored[1]).toMatchObject({
      productId: UUID_P,
      costCenterId: UUID_C,
      revenueAccountId: UUID_A,
    });
    expect(stored[5]).toMatchObject({ marginScheme: true, marginPurchaseCost: 18000 });
  });

  it("opening a stored template and saving it unedited stores the same lines", () => {
    const first = createRecurringInvoiceSchema.parse({
      customerName: "Acme",
      frequency: "monthly",
      startDate: "2031-01-15",
      lines: payloadOf(invoiceLines),
    });
    const storedJson = canonicalTemplateLines(first.lines);
    // handleEdit: stored lines -> form -> payload -> PATCH body -> canonical storage.
    const again = createRecurringInvoiceSchema.parse({
      customerName: "Acme",
      frequency: "monthly",
      startDate: "2031-01-15",
      lines: payloadOf(JSON.parse(storedJson)),
    });
    expect(canonicalTemplateLines(again.lines)).toBe(storedJson);
  });

  it("an old template (no new fields) still parses and keeps its lines", () => {
    const legacy = [
      {
        description: "Rent",
        quantity: 1,
        unitPrice: 840,
        vatRate: 0.05,
        vatSupplyType: "standard_rated",
        discountType: "percent",
        discountValue: 20,
        productId: UUID_P,
      },
    ];
    const body = createRecurringInvoiceSchema.parse({
      customerName: "Acme",
      frequency: "monthly",
      startDate: "2031-01-15",
      lines: payloadOf(legacy),
    });
    expect(JSON.parse(canonicalTemplateLines(body.lines))).toEqual(
      legacy.map((l) => ({ ...l, unitPrice: "840.00" }))
    );
  });

  it("the editor cycle total equals the server's, to the fils", () => {
    const body = createRecurringInvoiceSchema.parse({
      customerName: "Acme",
      frequency: "monthly",
      startDate: "2031-01-15",
      lines: payloadOf(invoiceLines),
    });
    const server = prepareSalesLines(
      body.lines.map((l) => ({
        description: l.description,
        quantity: l.quantity,
        unitPrice: l.unitPrice,
        vatRate: l.vatRate,
        vatSupplyType: l.vatSupplyType ?? null,
        discountType: l.discountType ?? null,
        discountValue: l.discountValue ?? null,
        marginScheme: l.marginScheme ?? false,
        marginPurchaseCost: l.marginScheme ? (l.marginPurchaseCost ?? null) : null,
      }))
    ).totals;
    const client = computeInvoiceFormTotals(invoiceLines.map((l) => totalsLine(toFormLine(l))));
    expect(client.totalFils).toBe(server.totalFils);
    expect(client.vatFils).toBe(server.vatFils);
    expect(client.subtotalFils).toBe(server.subtotalFils);
  });

  it("AED 1,050 with a 20% discount is AED 840 plus VAT, not 1,050 plus VAT", () => {
    const t = computeInvoiceFormTotals([totalsLine(toFormLine(invoiceLines[0]))]);
    expect(t.subtotal).toBe(840);
    expect(t.total).toBe(882);
  });

  it("refuses an invoice with a document discount or reverse charge", () => {
    expect(recurringBlockReason({ discountType: "percent", discountValue: "10" })).toBe(
      "documentDiscount"
    );
    expect(recurringBlockReason({ discountType: "amount", discountValue: 5 })).toBe(
      "documentDiscount"
    );
    expect(recurringBlockReason({ reverseCharge: true })).toBe("reverseCharge");
    expect(
      recurringBlockReason({ discountType: null, discountValue: null, reverseCharge: false })
    ).toBeNull();
    expect(recurringBlockReason({ discountType: "percent", discountValue: 0 })).toBeNull();
  });

  it("only ids the stored template did not already hold are checked", () => {
    const stored = JSON.stringify([{ description: "x", productId: UUID_P, costCenterId: UUID_C }]);
    const out = newRefsOnly(
      [
        {
          productId: UUID_P,
          costCenterId: "44444444-4444-4444-8444-444444444444",
          revenueAccountId: UUID_A,
        },
      ],
      stored
    );
    expect(out[0]).toEqual({
      productId: null,
      costCenterId: "44444444-4444-4444-8444-444444444444",
      revenueAccountId: UUID_A,
    });
    expect(newRefsOnly([{ productId: UUID_P }], "not json")[0].productId).toBe(UUID_P);
  });
});
