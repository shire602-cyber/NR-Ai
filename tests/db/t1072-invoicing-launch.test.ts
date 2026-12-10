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
    const tooMany = await credit(t, inv.id, line(productId, 5));
    expect(tooMany.status, tooMany.text).toBe(201);
    const refused = await t.as.post(`/api/credit-notes/${tooMany.body.id}/issue`, {});
    expect(refused.status, refused.text).toBe(409);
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
