/**
 * T-1099: an in-app save (invoice payment, receipt over several invoices, cash sale, bill payment,
 * credit-note draft, stock movement) may carry an Idempotency-Key. Same key + same content returns
 * the first result without posting again; same key + different content is refused; a key belongs to
 * one company and user; the key rolls back with a failed posting; two at once post once. Without a
 * key the behaviour is unchanged. Needs real Postgres for the concurrent cases.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const DATE = "2026-10-01";
const keyOf = () => `key-${randomUUID()}`;
const hdr = (key: string) => ({ headers: { "Idempotency-Key": key } });

async function issuedInvoice(t: Tenant, unitPrice = 1000) {
  const c = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Repeat Key Customer LLC",
    date: DATE,
    dueDate: "2026-10-31",
    currency: "AED",
    lines: [
      {
        description: "Consulting",
        quantity: 1,
        unitPrice,
        vatRate: 0,
        vatSupplyType: "zero_rated",
      },
    ],
  });
  expect(c.status, c.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return c.body.id as string;
}

async function approvedBill(t: Tenant) {
  const c = await t.as.post(`${base(t)}/bills`, {
    vendor_name: "Repeat Key Vendor LLC",
    bill_number: `B-${randomUUID().slice(0, 6)}`,
    bill_date: DATE,
    due_date: "2026-10-31",
    line_items: [{ description: "Service", quantity: 1, unit_price: 1000, vat_rate: 0 }],
  });
  expect(c.status, c.text).toBe(200);
  const a = await t.as.post(`/api/bills/${c.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return c.body.id as string;
}

async function stockedProduct(t: Tenant) {
  const p = await t.as.post(`${base(t)}/products`, {
    name: `Widget ${randomUUID().slice(0, 4)}`,
    unitPrice: 100,
    costPrice: 0,
  });
  expect(p.status, p.text).toBe(200);
  return p.body.id as string;
}

const count = async (sqlText: string, params: unknown[]) =>
  (await h.sql<{ n: number }>(sqlText, params))[0].n;

interface Scenario {
  name: string;
  /** Prepare records; returns an opaque context. */
  setup: (t: Tenant) => Promise<any>;
  /** Send the save. `variant` 1 changes the content. */
  send: (t: Tenant, ctx: any, key: string | null, variant?: number) => Promise<any>;
  /** How many postings the context has now. */
  posted: (t: Tenant, ctx: any) => Promise<number>;
  /** Void or delete what the first save created. */
  undo: (t: Tenant, ctx: any, first: any) => Promise<void>;
  /** A request that is refused before anything is written (status >= 400). */
  refused: (t: Tenant, ctx: any, key: string) => Promise<any>;
  okStatus: number;
  /** Postings one save makes. */
  unit?: number;
}

const reverse = async (t: Tenant, paymentId: string) => {
  const { reverseInvoicePayment } = await import("../../server/services/invoice-payment.service");
  const r = await reverseInvoicePayment({
    companyId: t.company.id,
    paymentId,
    actorId: t.user.id,
    reason: "Entered in error",
    date: DATE,
  });
  expect(r.reversed).toBe(true);
};

const scenarios: Scenario[] = [
  {
    name: "invoice payment",
    okStatus: 201,
    setup: async (t) => ({
      invoiceId: await issuedInvoice(t),
      bankId: (await accountByCode(t, "1020")).id,
    }),
    send: (t, c, key, v = 0) =>
      t.as.post(
        `${base(t)}/invoices/${c.invoiceId}/payments`,
        { amount: 100 + v, date: DATE, paymentAccountId: c.bankId },
        key ? hdr(key) : undefined
      ),
    posted: (_t, c) =>
      count(`SELECT count(*)::int AS n FROM invoice_payments WHERE invoice_id = $1`, [c.invoiceId]),
    undo: async (t, _c, first) => reverse(t, first.body.payment.id),
    refused: (t, c, key) =>
      t.as.post(
        `${base(t)}/invoices/${c.invoiceId}/payments`,
        { amount: 999999, date: DATE, paymentAccountId: c.bankId },
        hdr(key)
      ),
  },
  {
    name: "receipt over several invoices",
    okStatus: 201,
    unit: 2,
    setup: async (t) => ({
      a: await issuedInvoice(t),
      b: await issuedInvoice(t),
      bankId: (await accountByCode(t, "1020")).id,
    }),
    send: (t, c, key, v = 0) =>
      t.as.post(
        `${base(t)}/receive-payments`,
        {
          customerName: "Repeat Key Customer LLC",
          paymentAccountId: c.bankId,
          date: DATE,
          amount: 300 + v,
          allocations: [
            { invoiceId: c.a, amount: 100 },
            { invoiceId: c.b, amount: 200 + v },
          ],
        },
        key ? hdr(key) : undefined
      ),
    posted: (_t, c) =>
      count(`SELECT count(*)::int AS n FROM invoice_payments WHERE invoice_id = ANY($1::uuid[])`, [
        [c.a, c.b],
      ]),
    undo: async (t, _c, first) => reverse(t, first.body.payments[0].paymentId),
    refused: (t, c, key) =>
      t.as.post(
        `${base(t)}/receive-payments`,
        {
          customerName: "Repeat Key Customer LLC",
          paymentAccountId: c.bankId,
          date: DATE,
          amount: 99999,
          allocations: [{ invoiceId: c.a, amount: 99999 }],
        },
        hdr(key)
      ),
  },
  {
    name: "cash sale",
    okStatus: 201,
    setup: async (t) => ({ bankId: (await accountByCode(t, "1020")).id }),
    send: (t, c, key, v = 0) =>
      t.as.post(
        `${base(t)}/cash-sales`,
        {
          customerName: "Walk-in customer",
          buyerType: "consumer",
          date: DATE,
          placeOfSupplyEmirate: "dubai",
          paymentAccountId: c.bankId,
          method: "cash",
          lines: [
            { description: "Counter service", quantity: 1, unitPrice: 100 + v, vatRate: 0.05 },
          ],
        },
        key ? hdr(key) : undefined
      ),
    posted: (t) =>
      count(
        `SELECT count(*)::int AS n FROM invoices WHERE company_id = $1 AND source = 'cash_sale'`,
        [t.company.id]
      ),
    undo: async (t, _c, first) => reverse(t, first.body.payment.id),
    refused: (t, c, key) =>
      t.as.post(
        `${base(t)}/cash-sales`,
        {
          customerName: "Walk-in customer",
          buyerType: "consumer",
          date: DATE,
          paymentAccountId: randomUUID(),
          lines: [{ description: "Counter service", quantity: 1, unitPrice: 100, vatRate: 0.05 }],
        },
        hdr(key)
      ),
  },
  {
    name: "bill payment",
    okStatus: 200,
    setup: async (t) => ({
      billId: await approvedBill(t),
      bankId: (await accountByCode(t, "1020")).id,
    }),
    send: (t, c, key, v = 0) =>
      t.as.post(
        `/api/bills/${c.billId}/payments`,
        { payment_date: DATE, amount: 100 + v, payment_account_id: c.bankId },
        key ? hdr(key) : undefined
      ),
    posted: (_t, c) =>
      count(
        `SELECT count(*)::int AS n FROM bill_payments WHERE bill_id = $1 AND kind <> 'reversal' AND status <> 'voided'`,
        [c.billId]
      ),
    undo: async (t, c, first) => {
      const v = await t.as.post(
        `/api/bills/${c.billId}/payments/${first.body.payment.id}/void`,
        {}
      );
      expect(v.status, v.text).toBeLessThan(300);
    },
    refused: (t, c, key) =>
      t.as.post(
        `/api/bills/${c.billId}/payments`,
        { payment_date: DATE, amount: 99999, payment_account_id: c.bankId },
        hdr(key)
      ),
  },
  {
    name: "credit-note draft",
    okStatus: 201,
    setup: async (t) => ({ invoiceId: await issuedInvoice(t) }),
    send: (t, c, key, v = 0) =>
      t.as.post(
        `${base(t)}/credit-notes`,
        { invoiceId: c.invoiceId, date: DATE, reason: v ? "Different reason" : "Returned" },
        key ? hdr(key) : undefined
      ),
    posted: (t, c) =>
      count(
        `SELECT count(*)::int AS n FROM invoices WHERE company_id = $1 AND invoice_type = 'credit_note' AND original_invoice_id = $2`,
        [t.company.id, c.invoiceId]
      ),
    undo: async (t, _c, first) => {
      const d = await t.as.delete(`/api/credit-notes/${first.body.id}`);
      expect(d.status, d.text).toBe(200);
    },
    refused: (t, c, key) =>
      t.as.post(`${base(t)}/credit-notes`, { invoiceId: randomUUID(), date: DATE }, hdr(key)),
  },
  {
    name: "stock movement",
    okStatus: 200,
    setup: async (t) => ({
      productId: await stockedProduct(t),
      bankId: (await accountByCode(t, "1020")).id,
    }),
    send: (t, c, key, v = 0) =>
      t.as.post(
        `/api/products/${c.productId}/movements`,
        {
          type: "purchase",
          quantity: 10 + v,
          unitCost: 40,
          counterAccountId: c.bankId,
          date: DATE,
        },
        key ? hdr(key) : undefined
      ),
    posted: (_t, c) =>
      count(`SELECT count(*)::int AS n FROM inventory_movements WHERE product_id = $1`, [
        c.productId,
      ]),
    undo: async (_t, c) => {
      // A reversed movement carries the id of its reversal (the engine sets it on void/unmatch).
      await h.sql(
        `UPDATE inventory_movements SET reversed_by_movement_id = gen_random_uuid() WHERE product_id = $1`,
        [c.productId]
      );
    },
    refused: (t, c, key) =>
      t.as.post(
        `/api/products/${c.productId}/movements`,
        { type: "purchase", quantity: 10, unitCost: 40, date: DATE },
        hdr(key)
      ),
  },
];

describe.each(scenarios)("T-1099 repeat key: $name", (s) => {
  it("same key and content returns the first result and posts once", async () => {
    const t = await h.createTenant();
    const c = await s.setup(t);
    const key = keyOf();
    const first = await s.send(t, c, key);
    expect(first.status, first.text).toBe(s.okStatus);
    expect(first.headers.get("Idempotent-Replayed")).toBeNull();
    const before = await s.posted(t, c);
    const again = await s.send(t, c, key);
    expect(again.status, again.text).toBe(s.okStatus);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await s.posted(t, c)).toBe(before);
    const idOf = (r: any) =>
      r.body.payment?.id ?? r.body.payments?.[0]?.paymentId ?? r.body.movement?.id ?? r.body.id;
    expect(idOf(again)).toBe(idOf(first));
  });

  it("same key with different content is refused and posts nothing more", async () => {
    const t = await h.createTenant();
    const c = await s.setup(t);
    const key = keyOf();
    expect((await s.send(t, c, key)).status).toBe(s.okStatus);
    const before = await s.posted(t, c);
    const other = await s.send(t, c, key, 1);
    expect(other.status, other.text).toBe(409);
    expect(other.body.code).toBe("REQUEST_KEY_REUSED");
    expect(await s.posted(t, c)).toBe(before);
  });

  it("a key belongs to one company and user: another tenant posts under it separately", async () => {
    const a = await h.createTenant();
    const b = await h.createSecondTenant();
    const ca = await s.setup(a);
    const cb = await s.setup(b);
    const key = keyOf();
    expect((await s.send(a, ca, key)).status).toBe(s.okStatus);
    const other = await s.send(b, cb, key);
    expect(other.status, other.text).toBe(s.okStatus);
    expect(other.headers.get("Idempotent-Replayed")).toBeNull();
    expect(await s.posted(b, cb)).toBeGreaterThan(0);
  });

  it("a refused first request stores no key, so the same key can be used afterwards", async () => {
    const t = await h.createTenant();
    const c = await s.setup(t);
    const key = keyOf();
    const bad = await s.refused(t, c, key);
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(await count(`SELECT count(*)::int AS n FROM request_keys WHERE key = $1`, [key])).toBe(
      0
    );
    const ok = await s.send(t, c, key);
    expect(ok.status, ok.text).toBe(s.okStatus);
    expect(await count(`SELECT count(*)::int AS n FROM request_keys WHERE key = $1`, [key])).toBe(
      1
    );
  });

  it("two requests at once under one key post once", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await h.createTenant();
    const c = await s.setup(t);
    const key = keyOf();
    const [r1, r2] = await Promise.all([s.send(t, c, key), s.send(t, c, key)]);
    expect(
      [r1.status, r2.status].every((x) => x === s.okStatus),
      `${r1.text} ${r2.text}`
    ).toBe(true);
    expect([r1, r2].filter((r) => r.headers.get("Idempotent-Replayed") === "true")).toHaveLength(1);
    const once = await s.posted(t, c);
    await s.send(t, c, key);
    expect(await s.posted(t, c)).toBe(once);
    expect(once).toBe(s.unit ?? 1);
  });

  it("a voided or deleted result is refused, never posted again", async () => {
    const t = await h.createTenant();
    const c = await s.setup(t);
    const key = keyOf();
    const first = await s.send(t, c, key);
    expect(first.status, first.text).toBe(s.okStatus);
    await s.undo(t, c, first);
    const before = await s.posted(t, c);
    const retry = await s.send(t, c, key);
    expect(retry.status, retry.text).toBe(409);
    expect(retry.body.code).toBe("REQUEST_RESULT_GONE");
    expect(await s.posted(t, c)).toBe(before);
  });

  it("without a key each save posts (unchanged behaviour)", async () => {
    const t = await h.createTenant();
    const c = await s.setup(t);
    if (s.name === "credit-note draft") return; // a second full draft is refused by existing rules
    const one = await s.send(t, c, null);
    const two = await s.send(t, c, null);
    expect(one.status, one.text).toBe(s.okStatus);
    expect(two.status, two.text).toBe(s.okStatus);
    expect(
      await count(`SELECT count(*)::int AS n FROM request_keys WHERE company_id = $1`, [
        t.company.id,
      ])
    ).toBe(0);
  });

  it("a malformed key is a 400", async () => {
    const t = await h.createTenant();
    const c = await s.setup(t);
    for (const bad of ["short", "has space in it", "bad/key/chars", "x".repeat(129)]) {
      const r = await s.send(t, c, bad);
      expect(r.status, bad).toBe(400);
      expect(r.body.code).toBe("INVALID_REQUEST_KEY");
    }
    expect(await s.posted(t, c)).toBe(0);
  });
});

describe("T-1099 repeat key: payments", () => {
  it("replays a full payment after the invoice is fully paid (not an overpayment)", async () => {
    const t = await h.createTenant();
    const invoiceId = await issuedInvoice(t);
    const bank = await accountByCode(t, "1020");
    const key = keyOf();
    const body = { amount: 1000, date: DATE, paymentAccountId: bank.id };
    const url = `${base(t)}/invoices/${invoiceId}/payments`;
    const first = await t.as.post(url, body, hdr(key));
    expect(first.status, first.text).toBe(201);
    expect(first.body.status).toBe("paid");
    const again = await t.as.post(url, body, hdr(key));
    expect(again.status, again.text).toBe(201);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect(again.body.payment.id).toBe(first.body.payment.id);
    // Without the key the same request is refused: the invoice is paid.
    const plain = await t.as.post(url, body);
    expect(plain.status).toBeGreaterThanOrEqual(400);
  });

  it("the same key on another invoice is a different request", async () => {
    const t = await h.createTenant();
    const a = await issuedInvoice(t);
    const b = await issuedInvoice(t);
    const bank = await accountByCode(t, "1020");
    const key = keyOf();
    const body = { amount: 100, date: DATE, paymentAccountId: bank.id };
    expect((await t.as.post(`${base(t)}/invoices/${a}/payments`, body, hdr(key))).status).toBe(201);
    const other = await t.as.post(`${base(t)}/invoices/${b}/payments`, body, hdr(key));
    expect(other.status, other.text).toBe(409);
    expect(other.body.code).toBe("REQUEST_KEY_REUSED");
    expect(
      await count(`SELECT count(*)::int AS n FROM invoice_payments WHERE invoice_id = $1`, [b])
    ).toBe(0);
  });

  it("another user of the same company does not share the key", async () => {
    const t = await h.createTenant();
    const colleague = await h.createSecondTenant();
    await h.sql(
      "INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'accountant')",
      [t.company.id, colleague.user.id]
    );
    const invoiceId = await issuedInvoice(t);
    const bank = await accountByCode(t, "1020");
    const key = keyOf();
    const body = { amount: 100, date: DATE, paymentAccountId: bank.id };
    const url = `${base(t)}/invoices/${invoiceId}/payments`;
    expect((await t.as.post(url, body, hdr(key))).status).toBe(201);
    const theirs = await colleague.as.post(url, body, hdr(key));
    expect(theirs.status, theirs.text).toBe(201);
    expect(theirs.headers.get("Idempotent-Replayed")).toBeNull();
    expect(
      await count(`SELECT count(*)::int AS n FROM invoice_payments WHERE invoice_id = $1`, [
        invoiceId,
      ])
    ).toBe(2);
  });

  it("a role that lost the right is refused before any stored result is returned", async () => {
    const t = await h.createTenant();
    const invoiceId = await issuedInvoice(t);
    const bank = await accountByCode(t, "1020");
    const key = keyOf();
    const body = { amount: 100, date: DATE, paymentAccountId: bank.id };
    const url = `${base(t)}/invoices/${invoiceId}/payments`;
    expect((await t.as.post(url, body, hdr(key))).status).toBe(201);
    await h.sql(`UPDATE company_users SET role = 'viewer' WHERE company_id = $1 AND user_id = $2`, [
      t.company.id,
      t.user.id,
    ]);
    const denied = await t.as.post(url, body, hdr(key));
    expect(denied.status, denied.text).toBe(403);
    expect(denied.headers.get("Idempotent-Replayed")).toBeNull();
    expect(denied.text).not.toContain("payment");
  });

  it("a replay adds no audit row, domain event or second journal entry", async () => {
    const t = await h.createTenant();
    const invoiceId = await issuedInvoice(t);
    const bank = await accountByCode(t, "1020");
    const key = keyOf();
    const body = { amount: 100, date: DATE, paymentAccountId: bank.id };
    const url = `${base(t)}/invoices/${invoiceId}/payments`;
    expect((await t.as.post(url, body, hdr(key))).status).toBe(201);
    const tallies = async () => ({
      audit: await count(`SELECT count(*)::int AS n FROM audit_logs WHERE company_id = $1`, [
        t.company.id,
      ]),
      events: await count(`SELECT count(*)::int AS n FROM domain_event_outbox`, []),
      journals: await count(
        `SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1`,
        [t.company.id]
      ),
    });
    const before = await tallies();
    expect((await t.as.post(url, body, hdr(key))).status).toBe(201);
    expect(await tallies()).toEqual(before);
  });

  it("a cash sale replay runs its after-commit work once", async () => {
    const t = await h.createTenant();
    const bank = await accountByCode(t, "1020");
    const key = keyOf();
    const body = {
      customerName: "Walk-in customer",
      buyerType: "consumer",
      date: DATE,
      placeOfSupplyEmirate: "dubai",
      paymentAccountId: bank.id,
      method: "cash",
      lines: [{ description: "Counter service", quantity: 1, unitPrice: 100, vatRate: 0.05 }],
    };
    const url = `${base(t)}/cash-sales`;
    const first = await t.as.post(url, body, hdr(key));
    expect(first.status, first.text).toBe(201);
    await new Promise((r) => setTimeout(r, 300));
    const tallies = async () => ({
      audit: await count(
        `SELECT count(*)::int AS n FROM audit_logs WHERE company_id = $1 AND action = 'invoice.cash_sale'`,
        [t.company.id]
      ),
      events: await count(`SELECT count(*)::int AS n FROM domain_event_outbox`, []),
    });
    const before = await tallies();
    expect(before.audit).toBe(1);
    const again = await t.as.post(url, body, hdr(key));
    expect(again.status, again.text).toBe(201);
    await new Promise((r) => setTimeout(r, 300));
    expect(await tallies()).toEqual(before);
    expect(again.body.number).toBe(first.body.number);
  });

  it("keyed saves touching the same invoices at once never deadlock", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    // The key lock is the first lock of each keyed transaction, so keyed saves add no lock cycle:
    // two receipts over the same invoices and a single payment on each, all under different keys. (Receipts listing the same invoices in opposite orders, or two payments on one invoice at
    // once, can conflict with or without a key; that existing behaviour is outside this change.)
    const t = await h.createTenant();
    const a = await issuedInvoice(t);
    const b = await issuedInvoice(t);
    const bank = await accountByCode(t, "1020");
    const receipt = () =>
      t.as.post(
        `${base(t)}/receive-payments`,
        {
          customerName: "Repeat Key Customer LLC",
          paymentAccountId: bank.id,
          date: DATE,
          amount: 200,
          allocations: [
            { invoiceId: a, amount: 100 },
            { invoiceId: b, amount: 100 },
          ],
        },
        hdr(keyOf())
      );
    const pay = (invoiceId: string) =>
      t.as.post(
        `${base(t)}/invoices/${invoiceId}/payments`,
        { amount: 100, date: DATE, paymentAccountId: bank.id },
        hdr(keyOf())
      );
    const rs = await Promise.all([receipt(), receipt(), pay(a), pay(b)]);
    for (const r of rs) expect(r.status, r.text).toBeLessThan(300);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM invoice_payments WHERE invoice_id = ANY($1::uuid[])`,
        [[a, b]]
      )
    ).toBe(6);
  });

  it("keys older than 72 hours are ignored and pruned on the next keyed write", async () => {
    const t = await h.createTenant();
    const invoiceId = await issuedInvoice(t);
    const bank = await accountByCode(t, "1020");
    const key = keyOf();
    const body = { amount: 100, date: DATE, paymentAccountId: bank.id };
    const url = `${base(t)}/invoices/${invoiceId}/payments`;
    expect((await t.as.post(url, body, hdr(key))).status).toBe(201);
    await h.sql(`UPDATE request_keys SET created_at = now() - interval '73 hours' WHERE key = $1`, [
      key,
    ]);
    const second = await t.as.post(url, body, hdr(key));
    expect(second.status, second.text).toBe(201);
    expect(second.headers.get("Idempotent-Replayed")).toBeNull();
    await h.sql(`UPDATE request_keys SET created_at = now() - interval '80 hours' WHERE key = $1`, [
      key,
    ]);
    expect((await t.as.post(url, { ...body, amount: 50 }, hdr(keyOf()))).status).toBe(201);
    expect(await count(`SELECT count(*)::int AS n FROM request_keys WHERE key = $1`, [key])).toBe(
      0
    );
  });
});

describe("T-1099 repeat key: receipt on a written-off invoice", () => {
  async function writtenOff() {
    const t = await h.createTenant({ planId: "professional" });
    const contact = await t.as.post(`${base(t)}/customer-contacts`, {
      name: "Acme LLC",
      email: "ap@acme.example",
    });
    expect(contact.status, contact.text).toBeLessThan(300);
    const c = await t.as.post(`${base(t)}/invoices`, {
      contactId: contact.body.id,
      placeOfSupplyEmirate: "dubai",
      date: "2026-01-05",
      lines: [
        { description: "Work", quantity: 1, unitPrice: 1000, vatRate: 0, vatSupplyType: "exempt" },
      ],
    });
    expect(c.status, c.text).toBe(200);
    const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
    expect(s.status, s.text).toBe(200);
    const w = await t.as.post(`${base(t)}/invoices/${c.body.id}/write-off`, {
      date: "2026-02-10",
      reason: "Insolvency",
    });
    expect(w.status, w.text).toBe(201);
    const bank = await accountByCode(t, "1020");
    return { t, invoiceId: c.body.id as string, bankId: bank.id };
  }
  const reinstatements = (invoiceId: string) =>
    count(
      `SELECT count(*)::int AS n FROM invoice_payments WHERE invoice_id = $1 AND method = 'write_off_reinstatement'`,
      [invoiceId]
    );
  const receipts = (invoiceId: string) =>
    count(
      `SELECT count(*)::int AS n FROM invoice_payments WHERE invoice_id = $1 AND method = 'bank'`,
      [invoiceId]
    );

  it("with a key, reinstates the write-off and records the receipt once; a retry replays", async () => {
    const { t, invoiceId, bankId } = await writtenOff();
    const url = `${base(t)}/invoices/${invoiceId}/payments`;
    const body = { amount: 1000, date: "2026-03-15", method: "bank", paymentAccountId: bankId };
    const key = keyOf();
    const first = await t.as.post(url, body, hdr(key));
    expect(first.status, first.text).toBe(201);
    expect(first.body.status).toBe("paid");
    expect(await reinstatements(invoiceId)).toBe(1);
    expect(await receipts(invoiceId)).toBe(1);
    const again = await t.as.post(url, body, hdr(key));
    expect(again.status, again.text).toBe(201);
    expect(again.headers.get("Idempotent-Replayed")).toBe("true");
    expect(await reinstatements(invoiceId)).toBe(1);
    expect(await receipts(invoiceId)).toBe(1);
  });

  it("books the same with and without a key", async () => {
    const a = await writtenOff();
    const b = await writtenOff();
    const body = (bankId: string) => ({
      amount: 1000,
      date: "2026-03-15",
      method: "bank",
      paymentAccountId: bankId,
    });
    const plain = await a.t.as.post(
      `${base(a.t)}/invoices/${a.invoiceId}/payments`,
      body(a.bankId)
    );
    const keyed = await b.t.as.post(
      `${base(b.t)}/invoices/${b.invoiceId}/payments`,
      body(b.bankId),
      hdr(keyOf())
    );
    expect(plain.status, plain.text).toBe(201);
    expect(keyed.status, keyed.text).toBe(201);
    expect(keyed.body.status).toBe(plain.body.status);
    const net = async (t: Tenant) =>
      h.sql(
        `SELECT a.code, SUM(ROUND(jl.debit*100) - ROUND(jl.credit*100))::bigint::text AS net
           FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
           JOIN accounts a ON a.id = jl.account_id
          WHERE je.company_id = $1 AND je.status = 'posted' GROUP BY a.code ORDER BY a.code`,
        [t.company.id]
      );
    expect(await net(b.t)).toEqual(await net(a.t));
  });

  it("two requests at once under one key reinstate and record once", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const { t, invoiceId, bankId } = await writtenOff();
    const url = `${base(t)}/invoices/${invoiceId}/payments`;
    const body = { amount: 1000, date: "2026-03-15", method: "bank", paymentAccountId: bankId };
    const key = keyOf();
    const [r1, r2] = await Promise.all([
      t.as.post(url, body, hdr(key)),
      t.as.post(url, body, hdr(key)),
    ]);
    expect(r1.status, r1.text).toBe(201);
    expect(r2.status, r2.text).toBe(201);
    expect(await receipts(invoiceId)).toBe(1);
    expect(await reinstatements(invoiceId)).toBe(1);
  });

  it("a failed receipt leaves the books right and the same key works on retry", async () => {
    const { t, invoiceId, bankId } = await writtenOff();
    const url = `${base(t)}/invoices/${invoiceId}/payments`;
    const key = keyOf();
    // A payment account that is not a bank account is refused after the reinstatement step.
    const [expense] = await h.sql<{ id: string }>(
      `SELECT id FROM accounts WHERE company_id = $1 AND type = 'expense' LIMIT 1`,
      [t.company.id]
    );
    const bad = await t.as.post(
      url,
      { amount: 1000, date: "2026-03-15", method: "bank", paymentAccountId: expense.id },
      hdr(key)
    );
    expect(bad.status).toBeGreaterThanOrEqual(400);
    expect(await receipts(invoiceId)).toBe(0);
    expect(await count(`SELECT count(*)::int AS n FROM request_keys WHERE key = $1`, [key])).toBe(
      0
    );
    const ok = await t.as.post(
      url,
      { amount: 1000, date: "2026-03-15", method: "bank", paymentAccountId: bankId },
      hdr(key)
    );
    expect(ok.status, ok.text).toBe(201);
    expect(await receipts(invoiceId)).toBe(1);
    expect(await reinstatements(invoiceId)).toBeLessThanOrEqual(1);
  });
});
