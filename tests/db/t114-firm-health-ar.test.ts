/**
 * T-114: /api/firm/health A/R must follow the settlement rule (partial payments, credit notes,
 * FX to AED) like /api/firm/overview, and a client whose A/R cannot be converted to AED gets
 * null, never 0 and never a foreign amount.
 *
 * Client A (AED books), all invoices dated and due in the past:
 *   inv1 10,000 + 5% VAT = 10,500, paid 9,500          -> open 1,000 (status 'partial')
 *   inv2  5,000 + 5% VAT =  5,250, fully credit-noted   -> open 0
 *   inv3 USD 1,000 + 5% VAT = USD 1,050 @ 3.6725        -> open AED 3,856.13 (booked at its own rate)
 * The old handler summed invoices.total for sent/partial: 10,500 + 5,250 + 1,050 = 16,800.
 */
import { expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-01-20";
const dueDate = "2026-02-01";

async function issue(
  t: Tenant,
  companyId: string,
  price: number,
  extra: Record<string, unknown> = {}
): Promise<string> {
  const draft = await t.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "T114 Customer",
    date,
    dueDate,
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Services", quantity: 1, unitPrice: price, vatRate: 5 }],
    ...extra,
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
  return draft.body.id as string;
}

async function newClient(t: Tenant, name: string): Promise<string> {
  const r = await t.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

const healthFor = async (t: Tenant, companyId: string) => {
  const res = await t.as.get("/api/firm/health");
  expect(res.status, res.text).toBe(200);
  return (res.body.clients as any[]).find((c) => c.companyId === companyId);
};

it("firm health A/R ties to the firm overview and the settlement rule", async () => {
  const owner = await h.createTenant({ name: "T114 Firm", firmRole: "firm_owner" });
  const cid = await newClient(owner, "T114 Client A");

  const inv1 = await issue(owner, cid, 10000);
  const bank = await accountByCode({ ...owner, company: { id: cid } } as Tenant, "1020");
  const pay = await owner.as.post(`/api/companies/${cid}/invoices/${inv1}/payments`, {
    date: "2026-01-25",
    method: "bank",
    paymentAccountId: bank.id,
    amount: 9500,
  });
  expect(pay.status, pay.text).toBe(201);

  const inv2 = await issue(owner, cid, 5000);
  const cn = await owner.as.post(`/api/companies/${cid}/invoices/${inv2}/credit-note`, { date });
  expect(cn.status, cn.text).toBe(201);

  await issue(owner, cid, 1000, { currency: "USD", exchangeRate: 3.6725 });

  const client = await healthFor(owner, cid);
  const overview = await owner.as.get("/api/firm/overview");
  expect(overview.status, overview.text).toBe(200);

  // Hand figure: 1,000 + USD 1,050 x 3.6725 (= 3,856.125, booked to the fil).
  expect(client.arHealth.totalOutstanding).toBeCloseTo(4856.13, 2);
  expect(client.arHealth.overdueAmount).toBeCloseTo(4856.13, 2);
  expect(client.arHealth.overdueCount).toBe(2);
  expect(client.arHealth.status).toBe("critical");
  // The same client, the same figure, on both firm screens.
  expect(client.arHealth.overdueAmount).toBe(overview.body.overdueAr);
});

it("a client whose A/R cannot be converted to AED gets null, not 0", async () => {
  const owner = await h.createTenant({ name: "T114 Firm Fx", firmRole: "firm_owner" });
  const cid = await newClient(owner, "T114 Client Fx");
  await issue(owner, cid, 1000);
  // Books in a currency with no rate to AED for this company.
  await h.sql(`UPDATE companies SET base_currency = 'JPY' WHERE id = $1`, [cid]);

  const client = await healthFor(owner, cid);
  expect(client.arHealth.totalOutstanding).toBeNull();
  expect(client.arHealth.overdueAmount).toBeNull();
  // The count is still known; the light is not green because the amount is unknown.
  expect(client.arHealth.overdueCount).toBe(1);
  expect(client.arHealth.status).toBe("critical");
});
