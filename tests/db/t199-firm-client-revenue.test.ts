/**
 * T-199: the firm client profile's money figure is `revenueAed` (posted GL revenue ex-VAT in AED,
 * `firmRevenueAed`), not a raw sum of invoice totals. Drafts, voided invoices and foreign amounts
 * at face value must not leak in; a client with no rate to AED is null (never 0).
 */
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function newClient(owner: Tenant, name: string) {
  const r = await owner.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function invoice(
  owner: Tenant,
  companyId: string,
  unitPrice: number,
  extra: Record<string, unknown> = {}
) {
  const r = await owner.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "T199 customer",
    date: "2026-11-10",
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Services", quantity: 1, unitPrice, vatRate: 5 }],
    ...extra,
  });
  expect(r.status, r.text).toBe(200);
  return r.body.id as string;
}

async function send(owner: Tenant, id: string) {
  const r = await owner.as.patch(`/api/invoices/${id}/status`, { status: "sent" });
  expect(r.status, r.text).toBe(200);
}

async function glRevenueAed(companyId: string): Promise<number> {
  const [row] = await h.sql<{ v: string }>(
    `SELECT COALESCE(SUM(jl.credit - jl.debit), 0)::text AS v
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.type = 'income'`,
    [companyId]
  );
  return Number(row.v);
}

it("T-199 revenueAed is posted GL revenue ex-VAT in AED; null with no rate to AED", async () => {
  const owner = await h.createTenant({ name: "T199 Firm", firmRole: "firm_owner" });
  const aed = await newClient(owner, "T199 Client Aed");
  const jpy = await newClient(owner, "T199 Client Jpy");

  // AED client: posted, draft (stays draft), void, and a USD invoice with a booking rate.
  await send(owner, await invoice(owner, aed, 1000));
  await invoice(owner, aed, 5000);
  const toVoid = await invoice(owner, aed, 700);
  await send(owner, toVoid);
  const voided = await owner.as.patch(`/api/invoices/${toVoid}/status`, { status: "void" });
  expect(voided.status, voided.text).toBe(200);
  await send(owner, await invoice(owner, aed, 100, { currency: "USD", exchangeRate: 3.6725 }));

  // JPY-base client: posted revenue, but no JPY -> AED rate exists.
  await send(owner, await invoice(owner, jpy, 800));
  await h.sql(`UPDATE companies SET base_currency = 'JPY' WHERE id = $1`, [jpy]);

  const list = await owner.as.get("/api/firm/clients");
  expect(list.status, list.text).toBe(200);
  const row = (id: string) =>
    (list.body as Array<Record<string, unknown>>).find((c) => c.id === id)!;

  const expected = await glRevenueAed(aed);
  // 1,000 + USD 100 at 3.6725 = 1,367.25 (draft and void excluded, VAT excluded).
  expect(expected).toBeCloseTo(1367.25, 2);
  expect(row(aed).revenueAed).toBeCloseTo(expected, 2);
  expect(row(aed).invoiceCount).toBe(4);
  expect(row(aed)).not.toHaveProperty("invoiceTotal");
  expect(row(jpy).revenueAed).toBeNull();
});
