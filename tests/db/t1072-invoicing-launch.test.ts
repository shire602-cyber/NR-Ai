/**
 * T-1072 invoicing launch fixes. Each describe proves one audit claim on the real app.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const DATE = "2026-11-10";

async function bankAccount(t: Tenant) {
  const r = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "Emirates NBD",
    bankName: "Emirates NBD",
  });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; glAccountId: string };
}

async function contact(t: Tenant) {
  const r = await t.as.post(`${base(t)}/customer-contacts`, {
    name: "Gulf Retail LLC",
    email: "ap@gulfretail.example",
    paymentTerms: 30,
    emirate: "dubai",
  });
  expect(r.status, r.text).toBeLessThan(300);
  return r.body as { id: string };
}

async function issued(t: Tenant, body: Record<string, unknown>) {
  const r = await t.as.post(`${base(t)}/invoices`, {
    date: DATE,
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 0.05 }],
    ...body,
  });
  expect(r.status, r.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${r.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return r.body as { id: string; number: string; total: number };
}

async function paymentLines(t: Tenant) {
  const rows = await h.sql<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, SUM(jl.debit)::text AS debit, SUM(jl.credit)::text AS credit
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.source = 'payment' GROUP BY a.code ORDER BY a.code`,
    [t.company.id]
  );
  return rows.map((r) => `${r.code} ${r.debit}/${r.credit}`);
}

describe("T-1072 item 1: receive payment, unapplied amount", () => {
  it("never settles another invoice with money the user left unapplied", async () => {
    const t = await h.createTenant();
    const bank = await bankAccount(t);
    const c = await contact(t);
    const a = await issued(t, { contactId: c.id, date: "2026-10-01" });
    const b = await issued(t, { contactId: c.id });
    // 1050 applied to A (paid in full), 100 applied to B (open 1050), 200 left unapplied.
    const r = await t.as.post(`${base(t)}/receive-payments`, {
      contactId: c.id,
      paymentAccountId: bank.glAccountId,
      date: "2026-11-12",
      amount: 1350,
      allocations: [
        { invoiceId: a.id, amount: 1050 },
        { invoiceId: b.id, amount: 100 },
      ],
    });
    expect(r.status, r.text).toBe(201);
    // The response says 200 is customer credit, so the ledger must agree.
    expect(r.body.customerCredit).toBe("200.00");
    expect(await paymentLines(t)).toEqual([
      "1021 1350.00/0.00",
      "1040 0.00/1150.00",
      "2055 0.00/200.00",
    ]);
    // B is still open for the 950 not paid; A is paid.
    const status = await h.sql<{ status: string }>(
      `SELECT status FROM invoices WHERE company_id = $1 ORDER BY date`,
      [t.company.id]
    );
    expect(status.map((x) => x.status)).toEqual(["paid", "partial"]);
  });

  it("refuses an unapplied amount when no invoice is settled in full, posting nothing", async () => {
    const t = await h.createTenant();
    const bank = await bankAccount(t);
    const c = await contact(t);
    const a = await issued(t, { contactId: c.id });
    const r = await t.as.post(`${base(t)}/receive-payments`, {
      contactId: c.id,
      paymentAccountId: bank.glAccountId,
      date: "2026-11-12",
      amount: 500,
      allocations: [{ invoiceId: a.id, amount: 100 }],
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("CREDIT_NEEDS_SETTLED_INVOICE");
    expect(await paymentLines(t)).toEqual([]);
  });
});

describe("T-1072 item 2: credit note lines keep the invoice line's treatment", () => {
  const credit = (t: Tenant, invoiceId: string, lines: unknown[], extra = {}) =>
    t.as.post(`${base(t)}/credit-notes`, { invoiceId, lines, reason: "Returned", ...extra });

  it("credits a profit-margin line at the VAT on its margin, not 5% of the price", async () => {
    const t = await h.createTenant();
    const c = await contact(t);
    const inv = await issued(t, {
      contactId: c.id,
      lines: [
        {
          description: "Used car",
          quantity: 1,
          unitPrice: 10500,
          vatRate: 5,
          marginScheme: true,
          marginPurchaseCost: 8400,
        },
      ],
    });
    expect(inv.total).toBe(10500);
    const cn = await credit(t, inv.id, [
      {
        description: "Used car",
        quantity: 1,
        unitPrice: 10500,
        vatRate: 5,
        marginScheme: true,
        marginPurchaseCost: 8400,
      },
    ]);
    expect(cn.status, cn.text).toBe(201);
    const issuedCn = await t.as.post(`/api/credit-notes/${cn.body.id}/issue`, {});
    expect(issuedCn.status, issuedCn.text).toBe(200);
    const [row] = await h.sql<{ vat: string; total: string }>(
      `SELECT vat_amount::text AS vat, total::text AS total FROM invoices WHERE id = $1`,
      [cn.body.id]
    );
    expect(Number(row.vat)).toBe(-100);
    expect(Number(row.total)).toBe(-10500);
  });

  async function stockedSale(t: Tenant) {
    const mk = async (name: string) => {
      const p = await t.as.post(`${base(t)}/products`, { name, unitPrice: 100, costPrice: 0 });
      expect(p.status, p.text).toBe(200);
      const mv = await t.as.post(`/api/products/${p.body.id}/movements`, {
        type: "purchase",
        quantity: 5,
        unitCost: 40,
        counterAccountId: (await accountByCode(t, "1020")).id,
      });
      expect(mv.status, mv.text).toBeLessThan(300);
      return p.body.id as string;
    };
    const productId = await mk("Widget");
    const otherId = await mk("Gadget");
    const c = await contact(t);
    const inv = await issued(t, {
      contactId: c.id,
      lines: [
        {
          description: "Widget",
          quantity: 2,
          unitPrice: 100,
          vatRate: 5,
          productId,
          discountType: "percent",
          discountValue: 10,
        },
      ],
    });
    return { productId, otherId, inv };
  }
  const stock = async (id: string) =>
    Number(
      (await h.sql(`SELECT current_stock FROM products WHERE id = $1`, [id]))[0].current_stock
    );

  it("restocks and credits the discounted price when the line carries productId and discount", async () => {
    const t = await h.createTenant();
    const { productId, inv } = await stockedSale(t);
    expect(inv.total).toBe(189);
    const cn = await credit(t, inv.id, [
      {
        description: "Widget",
        quantity: 1,
        unitPrice: 100,
        vatRate: 5,
        productId,
        discountType: "percent",
        discountValue: 10,
      },
    ]);
    expect(cn.status, cn.text).toBe(201);
    const done = await t.as.post(`/api/credit-notes/${cn.body.id}/issue`, {});
    expect(done.status, done.text).toBe(200);
    expect(done.body.total).toBe(94.5);
    expect(await stock(productId)).toBe(4);
  });

  it("does not return stock for a product the invoice did not sell, or more than was sold", async () => {
    const t = await h.createTenant();
    const { productId, otherId, inv } = await stockedSale(t);
    const line = (id: string, quantity: number) => [
      {
        description: "Widget",
        quantity,
        unitPrice: 100,
        vatRate: 5,
        productId: id,
        discountType: "percent",
        discountValue: 10,
      },
    ];
    const foreign = await credit(t, inv.id, line(otherId, 1));
    expect(foreign.status, foreign.text).toBe(201);
    expect((await t.as.post(`/api/credit-notes/${foreign.body.id}/issue`, {})).status).toBe(200);
    expect(await stock(otherId)).toBe(5);
    // More than was sold is refused when the draft is made, so it takes no number.
    const tooMany = await credit(t, inv.id, line(productId, 5));
    expect(tooMany.status, tooMany.text).toBe(409);
    expect(await stock(productId)).toBe(3);
  });
});

describe("T-1072 item 4: credit note numbers", () => {
  it("moves on to a free number when an invoice already holds the next credit note number", async () => {
    const t = await h.createTenant();
    const c = await contact(t);
    const inv = await issued(t, { contactId: c.id });
    // Same prefix and padding as invoices: the first credit note number is the invoice's number.
    const m = /^(.*)-\d{4}-(\d+)$/.exec(inv.number)!;
    await h.sql(
      `INSERT INTO document_numbering_settings (company_id, doc_type, prefix, padding, yearly_reset)
       VALUES ($1, 'credit_note', $2, $3, true)
       ON CONFLICT (company_id, doc_type) DO UPDATE SET prefix = $2, padding = $3, yearly_reset = true`,
      [t.company.id, m[1], m[2].length]
    );
    const cn = await t.as.post(`${base(t)}/credit-notes`, { invoiceId: inv.id, reason: "Return" });
    expect(cn.status, cn.text).toBe(201);
    expect(cn.body.number).not.toBe(inv.number);
  });
});

describe("T-1072 item 5: a reversed overpayment no longer reduces A/R", () => {
  it("A/R, customer credit (2055) and the aging all return to the invoice's open balance", async () => {
    const t = await h.createTenant();
    const c = await contact(t);
    const bank = await accountByCode(t, "1020");
    const inv = await issued(t, { contactId: c.id });
    const pay = await t.as.post(`${base(t)}/invoices/${inv.id}/payments`, {
      date: "2026-11-12",
      amount: 1250,
      paymentAccountId: bank.id,
      allowCredit: true,
    });
    expect(pay.status, pay.text).toBe(201);
    const { reverseInvoicePayment } = await import("../../server/services/invoice-payment.service");
    const r = await reverseInvoicePayment({
      paymentId: pay.body.payment?.id ?? pay.body.id,
      companyId: t.company.id,
      actorId: t.user.id,
      reason: "Bounced",
    } as never);
    expect(r.reversed).toBe(true);
    const bal = async (code: string) =>
      Number(
        (
          await h.sql<{ b: string }>(
            `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::text AS b FROM journal_lines jl
               JOIN journal_entries je ON je.id = jl.entry_id AND je.status = 'posted'
               JOIN accounts a ON a.id = jl.account_id
              WHERE a.code = $2 AND je.company_id = $1`,
            [t.company.id, code]
          )
        )[0].b
      );
    expect(await bal("1040")).toBe(1050);
    expect(await bal("2055")).toBe(0);
    const { agedReceivables } = await import("../../server/reporting/aging");
    const aging = await agedReceivables({ companyId: t.company.id, asOf: "2026-11-30" });
    expect(aging.netTotal).toBe(1050);
    const credits = await h.sql<{ status: string }>(
      `SELECT status FROM customer_credits WHERE company_id = $1`,
      [t.company.id]
    );
    expect(credits.map((x) => x.status)).toEqual(["void"]);
  });
});

describe("T-1072 invoice discount carried onto credit notes", () => {
  const credit = (t: Tenant, invoiceId: string, lines: unknown[]) =>
    t.as.post(`${base(t)}/credit-notes`, { invoiceId, lines, reason: "Return" });
  const issue = async (t: Tenant, id: string) => {
    const r = await t.as.post(`/api/credit-notes/${id}/issue`, {});
    return r;
  };
  const L = (description: string, quantity: number, unitPrice: number, extra = {}) => ({
    description,
    quantity,
    unitPrice,
    vatRate: 5,
    ...extra,
  });

  it("a full credit by lines equals an invoice with a whole-invoice percentage discount", async () => {
    const t = await h.createTenant();
    const c = await contact(t);
    const inv = await issued(t, {
      contactId: c.id,
      discountType: "percent",
      discountValue: 10,
      lines: [L("A", 3, 33.33), L("B", 1, 10.01)],
    });
    const cn = await credit(t, inv.id, [L("A", 3, 33.33), L("B", 1, 10.01)]);
    expect(cn.status, cn.text).toBe(201);
    const done = await issue(t, cn.body.id);
    expect(done.status, done.text).toBe(200);
    expect(done.body.total).toBe(inv.total);
  });

  type Doc = { subtotal: number; vat: number; total: number };
  const docOf = async (id: string): Promise<Doc> => {
    const [r] = await h.sql<{ subtotal: string; vat: string; total: string }>(
      `SELECT abs(subtotal)::text AS subtotal, abs(vat_amount)::text AS vat, abs(total)::text AS total
         FROM invoices WHERE id = $1`,
      [id]
    );
    return { subtotal: Number(r.subtotal), vat: Number(r.vat), total: Number(r.total) };
  };
  /** Per account, invoice journals net to zero once the credit notes mirror them. */
  const netByAccount = async (t: Tenant) =>
    (
      await h.sql<{ code: string; net: string }>(
        `SELECT a.code, SUM(round((jl.debit - jl.credit) * 100))::text AS net
           FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
           JOIN accounts a ON a.id = jl.account_id
          WHERE je.company_id = $1 AND je.status = 'posted' AND je.source = 'invoice'
          GROUP BY a.code HAVING SUM(round((jl.debit - jl.credit) * 100)) <> 0`,
        [t.company.id]
      )
    ).map((r) => `${r.code}:${r.net}`);
  const issueOk = async (t: Tenant, id: string) => {
    const r = await issue(t, id);
    expect(r.status, r.text).toBe(200);
    return r;
  };

  it("mixed 5%, 0%, exempt and margin lines with line and amount invoice discounts credit to the fil", async () => {
    const t = await h.createTenant();
    const c = await contact(t);
    const lines = [
      L("A", 3, 33.33, { discountType: "percent", discountValue: 10 }),
      L("B", 2, 17.77, { vatRate: 0, vatSupplyType: "zero_rated" }),
      L("C", 1, 50.55, { vatRate: 0, vatSupplyType: "exempt" }),
      L("D", 1, 1050, { marginScheme: true, marginPurchaseCost: 840 }),
    ];
    const inv = await issued(t, {
      contactId: c.id,
      discountType: "amount",
      discountValue: 37.77,
      lines,
    });
    const cn = await credit(t, inv.id, lines);
    expect(cn.status, cn.text).toBe(201);
    await issueOk(t, cn.body.id);
    expect(await docOf(cn.body.id)).toEqual(await docOf(inv.id));
    expect(await netByAccount(t)).toEqual([]);
  });

  it("partial credits take their share and several partials add up to the invoice exactly", async () => {
    for (const discount of [
      { discountType: "percent", discountValue: 7.5 },
      { discountType: "amount", discountValue: 13.37 },
    ]) {
      const t = await h.createTenant();
      const c = await contact(t);
      const full = [
        L("A", 3, 19.99),
        L("B", 2, 7.07, { vatRate: 0, vatSupplyType: "zero_rated" }),
        L("C", 1, 3.33),
      ];
      const inv = await issued(t, { contactId: c.id, ...discount, lines: full });
      const parts = [
        [L("A", 1, 19.99), L("B", 1, 7.07, { vatRate: 0, vatSupplyType: "zero_rated" })],
        [L("A", 1, 19.99)],
        [
          L("A", 1, 19.99),
          L("B", 1, 7.07, { vatRate: 0, vatSupplyType: "zero_rated" }),
          L("C", 1, 3.33),
        ],
      ];
      const totals: number[] = [];
      for (const lines of parts) {
        const cn = await credit(t, inv.id, lines);
        expect(cn.status, JSON.stringify(discount) + cn.text).toBe(201);
        await issueOk(t, cn.body.id);
        totals.push((await docOf(cn.body.id)).total);
      }
      // No credit but the last may use up more than its fair share.
      expect(Math.round(totals.reduce((a, b) => a + b, 0) * 100)).toBe(Math.round(inv.total * 100));
      expect(await netByAccount(t)).toEqual([]);
      const over = await credit(t, inv.id, [L("A", 1, 19.99)]);
      expect(over.status).toBeGreaterThanOrEqual(400);
    }
  });

  it("returns stock and credits the discounted share of a stocked item", async () => {
    const t = await h.createTenant();
    const c = await contact(t);
    const p = await t.as.post(`${base(t)}/products`, {
      name: "Widget",
      unitPrice: 100,
      costPrice: 0,
    });
    const mv = await t.as.post(`/api/products/${p.body.id}/movements`, {
      type: "purchase",
      quantity: 10,
      unitCost: 40,
      counterAccountId: (await accountByCode(t, "1020")).id,
    });
    expect(mv.status, mv.text).toBeLessThan(300);
    const line = (q: number) => L("Widget", q, 100, { productId: p.body.id });
    const inv = await issued(t, {
      contactId: c.id,
      discountType: "percent",
      discountValue: 10,
      lines: [line(4)],
    });
    const cn = await credit(t, inv.id, [line(2)]);
    await issueOk(t, cn.body.id);
    expect((await docOf(cn.body.id)).total).toBe(189);
    const [stock] = await h.sql<{ s: string }>(
      `SELECT current_stock::text AS s FROM products WHERE id = $1`,
      [p.body.id]
    );
    expect(Number(stock.s)).toBe(8);
  });

  it("foreign currency: the credit equals the invoice in document currency and in AED", async () => {
    const t = await h.createTenant();
    const c = await contact(t);
    const lines = [
      L("A", 3, 33.33, { discountType: "amount", discountValue: 4.5 }),
      L("B", 1, 10.01),
    ];
    const inv = await issued(t, {
      contactId: c.id,
      currency: "USD",
      exchangeRate: 3.6725,
      discountType: "percent",
      discountValue: 12.5,
      lines,
    });
    const cn = await credit(t, inv.id, lines);
    expect(cn.status, cn.text).toBe(201);
    await issueOk(t, cn.body.id);
    expect(await docOf(cn.body.id)).toEqual(await docOf(inv.id));
    expect(await netByAccount(t)).toEqual([]);
  });

  it("an invoice part credited before the discount was carried: the last credit absorbs it, never over the invoice", async () => {
    const t = await h.createTenant();
    const c = await contact(t);
    const inv = await issued(t, {
      contactId: c.id,
      discountType: "amount",
      discountValue: 100,
      lines: [L("A", 10, 100)],
    });
    // A credit as the old code made it: full price, no share of the discount.
    const old = await credit(t, inv.id, [L("A", 2, 100)]);
    expect(old.status, old.text).toBe(201);
    await h.sql(
      `UPDATE invoices SET subtotal = -200, vat_amount = -10, total = -210, base_currency_amount = -210,
              discount_amount = 0, discount_type = NULL, discount_value = NULL WHERE id = $1`,
      [old.body.id]
    );
    await h.sql(
      `UPDATE invoice_lines SET net_amount = -200, discount_amount = 0, document_discount_amount = NULL
        WHERE invoice_id = $1`,
      [old.body.id]
    );
    await issueOk(t, old.body.id);
    const last = await credit(t, inv.id, [L("A", 8, 100)]);
    expect(last.status, last.text).toBe(201);
    await issueOk(t, last.body.id);
    const sum = (await docOf(old.body.id)).total + (await docOf(last.body.id)).total;
    expect(Math.round(sum * 100)).toBe(Math.round(inv.total * 100));
    expect(await netByAccount(t)).toEqual([]);
    const more = await credit(t, inv.id, [L("A", 1, 100)]);
    expect(more.status).toBeGreaterThanOrEqual(400);
  });

  it("one line of two with a 10% invoice discount credits 94.50 with VAT 4.50", async () => {
    const t = await h.createTenant();
    const c = await contact(t);
    const inv = await issued(t, {
      contactId: c.id,
      discountType: "percent",
      discountValue: 10,
      lines: [L("A", 1, 100), L("B", 1, 100)],
    });
    const cn = await credit(t, inv.id, [L("A", 1, 100)]);
    expect(cn.status, cn.text).toBe(201);
    expect(await docOf(cn.body.id)).toEqual({ subtotal: 90, vat: 4.5, total: 94.5 });
    // A whole-invoice credit is the invoice, not 210.
    const rest = await credit(t, inv.id, [L("B", 1, 100)]);
    expect(rest.status, rest.text).toBe(201);
    expect((await docOf(rest.body.id)).total).toBe(94.5);
  });

  it("10.00 off three units: three single-unit credits add up to the invoice", async () => {
    const t = await h.createTenant();
    const c = await contact(t);
    const inv = await issued(t, {
      contactId: c.id,
      discountType: "amount",
      discountValue: 10,
      lines: [L("A", 3, 33.33)],
    });
    let sum = 0;
    for (let i = 0; i < 3; i++) {
      const cn = await credit(t, inv.id, [L("A", 1, 33.33)]);
      expect(cn.status, cn.text).toBe(201);
      await issueOk(t, cn.body.id);
      sum += (await docOf(cn.body.id)).total * 100;
    }
    expect(Math.round(sum)).toBe(Math.round(inv.total * 100));
    expect(await netByAccount(t)).toEqual([]);
  });

  it("a refused credit does not use up a credit note number", async () => {
    const t = await h.createTenant();
    const c = await contact(t);
    const inv = await issued(t, { contactId: c.id, lines: [L("A", 1, 100)] });
    const first = await credit(t, inv.id, [L("A", 1, 60)]);
    expect(first.status, first.text).toBe(201);
    const refused = await credit(t, inv.id, [L("A", 1, 500)]);
    expect(refused.status).toBe(409);
    const next = await credit(t, inv.id, [L("A", 1, 10)]);
    expect(next.status, next.text).toBe(201);
    const n = (x: string) => Number(/(\d+)$/.exec(x)![1]);
    expect(n(next.body.number)).toBe(n(first.body.number) + 1);
  });
});
