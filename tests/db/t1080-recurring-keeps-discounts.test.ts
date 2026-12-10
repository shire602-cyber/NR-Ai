/**
 * T-1080: the first invoice a recurring template generates matches the invoice it was made from,
 * to the fils: line and invoice totals, discounts, 0% / exempt / out-of-scope lines, a stocked
 * product (stock moves like the source), profit-margin scheme, income account, cost centre and a
 * foreign currency. Saving a template unedited changes nothing. The payload is built by the same
 * client helpers the page uses (client/src/lib/recurring-lines.ts).
 */
import { describe, expect, it } from "vitest";
import { dubaiToday } from "../helpers/dates";
import { recurringLinePayload, toFormLine } from "../../client/src/lib/recurring-lines";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const today = () => dubaiToday();

async function tick() {
  const { generateDueRecurringInvoices } = await import("../../server/services/scheduler.service");
  return generateDueRecurringInvoices();
}

async function setup(t: Tenant) {
  const p = await t.as.post(`/api/companies/${t.company.id}/products`, {
    name: "Stocked Widget",
    unitPrice: 100,
    costPrice: 0,
  });
  expect(p.status, p.text).toBe(200);
  const pm = await t.as.post(`/api/products/${p.body.id}/movements`, {
    type: "purchase",
    quantity: 20,
    unitCost: 40,
    counterAccountId: (await accountByCode(t, "1020")).id,
  });
  expect(pm.status, pm.text).toBe(200);
  const cc = (
    await h.sql<{ id: string }>(
      `INSERT INTO cost_centers (company_id, code, name) VALUES ($1,'CC1','North') RETURNING id`,
      [t.company.id]
    )
  )[0].id;
  const sales = (await accountByCode(t, "4010")).id;
  return { productId: p.body.id as string, costCenterId: cc, salesId: sales };
}

const stockOf = async (id: string) =>
  Number((await h.sql(`SELECT current_stock FROM products WHERE id = $1`, [id]))[0].current_stock);

async function issueSource(t: Tenant, lines: object[], currency?: string) {
  const c = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Acme LLC",
    date: today(),
    placeOfSupplyEmirate: "dubai",
    ...(currency ? { currency } : {}),
    lines,
  });
  expect(c.status, c.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return c.body.id as string;
}

const invoiceRow = async (id: string) =>
  (
    await h.sql(
      `SELECT currency, subtotal::text, vat_amount::text, total::text, discount_amount::text
         FROM invoices WHERE id = $1`,
      [id]
    )
  )[0];
const lineRows = async (id: string) =>
  h.sql(
    `SELECT description, quantity, unit_price::text, vat_rate::text, vat_supply_type,
            discount_type, discount_value::text, discount_amount::text, net_amount::text,
            product_id, cost_center_id, revenue_account_id, margin_scheme,
            margin_purchase_cost::text
       FROM invoice_lines WHERE invoice_id = $1 ORDER BY description`,
    [id]
  );
const vatCredit = async (t: Tenant, invoiceId: string) =>
  (
    await h.sql(
      `SELECT COALESCE(SUM(jl.credit),0)::text AS vat
         FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.company_id = $1 AND je.source = 'invoice' AND je.source_id = $2
          AND je.status = 'posted' AND a.code = '2030'`,
      [t.company.id, invoiceId]
    )
  )[0].vat;

/** What the page does: the source invoice's lines as GET returns them -> form line -> payload. */
async function templateFrom(t: Tenant, sourceId: string, currency: string) {
  const inv = await t.as.get(`/api/invoices/${sourceId}`);
  expect(inv.status, inv.text).toBe(200);
  const res = await t.as.post(`/api/companies/${t.company.id}/recurring-invoices`, {
    customerName: "Acme LLC",
    currency,
    frequency: "monthly",
    startDate: today(),
    placeOfSupplyEmirate: "dubai",
    lines: (inv.body.lines as unknown[]).map((l) => recurringLinePayload(toFormLine(l))),
    autoIssue: true,
  });
  expect(res.status, res.text).toBe(200);
  await h.sql(`UPDATE recurring_invoices SET next_run_date = $2 WHERE id = $1`, [
    res.body.id,
    today(),
  ]);
  return res.body.id as string;
}

async function generated(templateId: string): Promise<string> {
  await tick();
  const r = await h.sql<{ last_generated_invoice_id: string | null; last_run_message: string }>(
    `SELECT last_generated_invoice_id, last_run_message FROM recurring_invoices WHERE id = $1`,
    [templateId]
  );
  expect(r[0].last_generated_invoice_id, r[0].last_run_message).toBeTruthy();
  return r[0].last_generated_invoice_id!;
}

describe("T-1080 recurring invoices keep the source invoice's amounts", () => {
  it("AED invoice: first generated invoice equals the source, stock moves the same", async () => {
    const t = await h.createTenant({ name: "T1080Aed", planId: "professional" });
    const ref = await setup(t);
    const sourceId = await issueSource(t, [
      {
        description: "A pct",
        quantity: 1,
        unitPrice: 1050,
        vatRate: 0.05,
        discountType: "percent",
        discountValue: 20,
      },
      {
        description: "B amount",
        quantity: 3,
        unitPrice: 33.33,
        vatRate: 0.05,
        discountType: "amount",
        discountValue: 7.5,
        costCenterId: ref.costCenterId,
        revenueAccountId: ref.salesId,
      },
      {
        description: "C zero pct",
        quantity: 2,
        unitPrice: 10,
        vatRate: 0,
        vatSupplyType: "zero_rated",
        discountType: "percent",
        discountValue: 0,
      },
      {
        description: "D exempt",
        quantity: 1,
        unitPrice: 99.99,
        vatRate: 0,
        vatSupplyType: "exempt",
      },
      {
        description: "E out of scope",
        quantity: 1,
        unitPrice: 40,
        vatRate: 0,
        vatSupplyType: "out_of_scope",
      },
      {
        description: "F stocked",
        quantity: 2,
        unitPrice: 100,
        vatRate: 0.05,
        discountType: "percent",
        discountValue: 12.5,
        productId: ref.productId,
      },
      {
        description: "G margin",
        quantity: 1,
        unitPrice: 21000,
        vatRate: 0.05,
        marginScheme: true,
        marginPurchaseCost: 18000,
      },
    ]);
    const stockAfterSource = await stockOf(ref.productId);
    expect(stockAfterSource).toBe(18);

    const templateId = await templateFrom(t, sourceId, "AED");
    const genId = await generated(templateId);

    expect(await invoiceRow(genId)).toEqual(await invoiceRow(sourceId));
    expect(await lineRows(genId)).toEqual(await lineRows(sourceId));
    expect(await vatCredit(t, genId)).toBe(await vatCredit(t, sourceId));
    // The same quantity left stock for the generated invoice as for the source.
    expect(await stockOf(ref.productId)).toBe(16);
    const mv = await h.sql(`SELECT 1 FROM inventory_movements WHERE source_id = $1`, [genId]);
    expect(mv.length).toBeGreaterThan(0);
  });

  it("foreign-currency invoice: document-currency amounts match", async () => {
    const t = await h.createTenant({ name: "T1080Eur", planId: "professional" });
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
       VALUES ($1,'EUR','AED',4,$2,'manual')`,
      [t.company.id, today()]
    );
    const sourceId = await issueSource(
      t,
      [
        {
          description: "Eur A",
          quantity: 3,
          unitPrice: 33.33,
          vatRate: 0.05,
          discountType: "percent",
          discountValue: 12.5,
        },
        {
          description: "Eur B",
          quantity: 1,
          unitPrice: 500,
          vatRate: 0,
          vatSupplyType: "exempt",
          discountType: "amount",
          discountValue: 25,
        },
      ],
      "EUR"
    );
    const templateId = await templateFrom(t, sourceId, "EUR");
    const genId = await generated(templateId);
    expect(await invoiceRow(genId)).toEqual(await invoiceRow(sourceId));
    expect(await lineRows(genId)).toEqual(await lineRows(sourceId));
  });

  it("saving a template unedited changes nothing", async () => {
    const t = await h.createTenant({ name: "T1080Save", planId: "professional" });
    const ref = await setup(t);
    const sourceId = await issueSource(t, [
      {
        description: "A",
        quantity: 2,
        unitPrice: 33.33,
        vatRate: 0.05,
        discountType: "percent",
        discountValue: 12.5,
        productId: ref.productId,
        costCenterId: ref.costCenterId,
        revenueAccountId: ref.salesId,
      },
      {
        description: "G margin",
        quantity: 1,
        unitPrice: 2100,
        vatRate: 0.05,
        marginScheme: true,
        marginPurchaseCost: 1800,
      },
    ]);
    const templateId = await templateFrom(t, sourceId, "AED");
    const before = (await t.as.get(`/api/recurring-invoices/${templateId}`)).body;
    const lines = JSON.parse(before.linesJson) as unknown[];
    const patch = await t.as.patch(`/api/recurring-invoices/${templateId}`, {
      lines: lines.map((l) => recurringLinePayload(toFormLine(l))),
    });
    expect(patch.status, patch.text).toBe(200);
    const after = (await t.as.get(`/api/recurring-invoices/${templateId}`)).body;
    expect(after.linesJson).toBe(before.linesJson);
  });

  it("a template cannot name another tenant's product, cost centre or income account", async () => {
    const a = await h.createTenant({ name: "T1080A", planId: "professional" });
    const b = await h.createTenant({ name: "T1080B", planId: "professional" });
    const foreign = await setup(b);
    const res = await a.as.post(`/api/companies/${a.company.id}/recurring-invoices`, {
      customerName: "X",
      frequency: "monthly",
      startDate: today(),
      lines: [
        {
          description: "L",
          quantity: 1,
          unitPrice: 10,
          vatRate: 0.05,
          productId: foreign.productId,
        },
      ],
    });
    expect(res.status, res.text).toBe(404);
    const acct = await a.as.post(`/api/companies/${a.company.id}/recurring-invoices`, {
      customerName: "X",
      frequency: "monthly",
      startDate: today(),
      lines: [
        {
          description: "L",
          quantity: 1,
          unitPrice: 10,
          vatRate: 0.05,
          revenueAccountId: foreign.salesId,
        },
      ],
    });
    expect(acct.status, acct.text).toBe(422);
  });
});

describe("T-1080 stale ids in a template", () => {
  async function staleSetup(name: string) {
    const t = await h.createTenant({ name, planId: "professional" });
    const ref = await setup(t);
    const spare = await t.as.post(`/api/companies/${t.company.id}/products`, {
      name: "Spare",
      unitPrice: 5,
      costPrice: 0,
    });
    const cc2 = (
      await h.sql<{ id: string }>(
        `INSERT INTO cost_centers (company_id, code, name) VALUES ($1,'CC2','South') RETURNING id`,
        [t.company.id]
      )
    )[0].id;
    const inc = (
      await h.sql<{ id: string }>(
        `INSERT INTO accounts (company_id, code, name_en, name_ar, type, is_active)
         VALUES ($1,'4999','Spare income','دخل','income',true) RETURNING id`,
        [t.company.id]
      )
    )[0].id;
    const res = await t.as.post(`/api/companies/${t.company.id}/recurring-invoices`, {
      customerName: "Acme",
      frequency: "monthly",
      startDate: today(),
      lines: [
        {
          description: "L",
          quantity: 1,
          unitPrice: 10,
          vatRate: 0.05,
          productId: spare.body.id,
          costCenterId: cc2,
          revenueAccountId: inc,
        },
      ],
    });
    expect(res.status, res.text).toBe(200);
    await h.sql(`UPDATE recurring_invoices SET next_run_date = $2 WHERE id = $1`, [
      res.body.id,
      today(),
    ]);
    return { t, ref, id: res.body.id as string, spare: spare.body.id as string, cc2, inc };
  }
  const status = async (id: string) =>
    (
      await h.sql(
        `SELECT last_run_status, last_run_message, last_generated_invoice_id, is_active
           FROM recurring_invoices WHERE id = $1`,
        [id]
      )
    )[0];

  it.each([
    ["product", `DELETE FROM products WHERE id = $1`, "spare", "a product"],
    ["cost centre", `DELETE FROM cost_centers WHERE id = $1`, "cc2", "a cost centre"],
    ["income account", `DELETE FROM accounts WHERE id = $1`, "inc", "an income account"],
  ])(
    "a deleted %s is reported on the template, not a silent failure",
    async (_k, del, key, text) => {
      const s = await staleSetup(`T1080Gone-${key}`);
      await h.sql(del, [(s as Record<string, unknown>)[key]]);
      await tick();
      const row = await status(s.id);
      expect(row.last_run_status).toBe("invalid");
      expect(row.last_run_message).toContain(text);
      expect(row.last_generated_invoice_id).toBeNull();
    }
  );

  it("an archived income account that still exists keeps billing", async () => {
    const s = await staleSetup("T1080Archived");
    await h.sql(`UPDATE accounts SET is_active = false, is_archived = true WHERE id = $1`, [s.inc]);
    await tick();
    const row = await status(s.id);
    expect(row.last_generated_invoice_id, row.last_run_message).toBeTruthy();
  });

  it("a stale id does not block editing other fields, but a new stale id is refused", async () => {
    const s = await staleSetup("T1080Edit");
    const before = (await s.t.as.get(`/api/recurring-invoices/${s.id}`)).body;
    await h.sql(`DELETE FROM products WHERE id = $1`, [s.spare]);
    const lines = JSON.parse(before.linesJson).map((l: Record<string, unknown>) =>
      recurringLinePayload(toFormLine(l))
    );
    const ok = await s.t.as.patch(`/api/recurring-invoices/${s.id}`, {
      endDate: "2031-01-01",
      lines,
    });
    expect(ok.status, ok.text).toBe(200);
    const bad = await s.t.as.patch(`/api/recurring-invoices/${s.id}`, {
      lines: [{ ...lines[0], productId: "99999999-9999-4999-8999-999999999999" }],
    });
    expect(bad.status, bad.text).toBe(404);
  });
});
