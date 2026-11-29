/**
 * T-059: the firm command-center batch VAT calc reads computeVat201 for each client's own VAT
 * period (boxes 12/13/14, box 14 signed) instead of summing paid-invoice headers by createdAt.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const PERIOD = { from: "2026-04-01", to: "2026-06-30" };

async function firmClient(owner: Tenant, name: string) {
  const r = await owner.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  const id = r.body.id as string;
  await h.sql(`UPDATE companies SET emirate = 'dubai', base_currency = 'AED' WHERE id = $1`, [id]);
  return id;
}

async function accountId(companyId: string, code: string) {
  const [row] = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = $2`,
    [companyId, code]
  );
  expect(row, `account ${code}`).toBeDefined();
  return row.id;
}

async function issueInvoice(owner: Tenant, companyId: string, unitPrice: number) {
  const draft = await owner.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "Customer",
    placeOfSupplyEmirate: "dubai",
    date: "2026-05-10",
    supplyDate: "2026-05-10",
    currency: "AED",
    lines: [{ description: "Item", quantity: 1, unitPrice, vatRate: 5 }],
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await owner.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  return draft.body.id as string;
}

async function postReceipt(owner: Tenant, companyId: string, amount: number, vatAmount: number) {
  const r = await owner.as.post(`/api/companies/${companyId}/receipts`, {
    merchant: "Supplier LLC",
    date: "2026-05-15",
    amount,
    vatAmount,
    currency: "AED",
    category: "Office Supplies",
  });
  expect(r.status, r.text).toBeLessThan(300);
  const p = await owner.as.post(`/api/receipts/${r.body.id}/post`, {
    accountId: await accountId(companyId, "5000"),
    paymentAccountId: await accountId(companyId, "1020"),
  });
  expect(p.status, p.text).toBe(200);
}

async function rowsFor(companyIds: string[]) {
  const { computeBatchVatRows } = await import("../../server/services/firm/batch-vat.service");
  const { db } = await import("../../server/db");
  const { companies } = await import("../../shared/schema");
  const { inArray } = await import("drizzle-orm");
  const cs = await db.select().from(companies).where(inArray(companies.id, companyIds));
  const rows = await computeBatchVatRows(cs, { period: PERIOD });
  return new Map(rows.map((r) => [r.companyId, r]));
}

describe("T-059 command-center batch VAT uses computeVat201", () => {
  it("reports boxes 12/13/14, a refund as a negative box 14, and incompleteness with its code", async () => {
    const owner = await h.createTenant({ name: "CC Vat Firm", firmRole: "firm_owner" });
    const sale = await firmClient(owner, "CC Vat Sale");
    const refund = await firmClient(owner, "CC Vat Refund");
    const broken = await firmClient(owner, "CC Vat Incomplete");

    // 1,000 sale at 5% = 50 output; 400 purchase with 20 VAT = 20 input. The invoice is only
    // sent (not paid), which the old paid-by-createdAt sum ignored.
    await issueInvoice(owner, sale, 1000);
    await postReceipt(owner, sale, 400, 20);
    // Input VAT only: a refund position (box 14 = -20), which the old code floored at 0.
    await postReceipt(owner, refund, 400, 20);
    const bad = await issueInvoice(owner, broken, 1000);
    await h.sql(`UPDATE invoices SET place_of_supply_emirate = NULL WHERE id = $1`, [bad]);

    const rows = await rowsFor([sale, refund, broken]);
    const s = rows.get(sale)!;
    expect(s).toMatchObject({ outputVat: 50, inputVat: 20, netPayable: 30, complete: true });
    expect(s.period).toEqual(PERIOD);
    expect(rows.get(refund)).toMatchObject({ outputVat: 0, inputVat: 20, netPayable: -20 });
    const b = rows.get(broken)!;
    expect(b.complete).toBe(false);
    expect(b.issues).toContain("EMIRATE_MISSING");
  });

  it("matches box 14 of the engine for the same period", async () => {
    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const owner = await h.createTenant({ name: "CC Vat Engine Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "CC Vat Engine");
    await issueInvoice(owner, id, 1000);
    const engine = await computeVat201({
      companyId: id,
      ...PERIOD,
      allowIncomplete: true,
      includeGroup: false,
    });
    const row = (await rowsFor([id])).get(id)!;
    expect(row.netPayable).toBe(engine.boxes.box14PayableTax);
    expect(row.outputVat).toBe(50);
  });
});
