/**
 * T-152: firm value-ops money follow-ups.
 *
 * Client A (AED books): a zero-rated invoice of 1,000 issued today and a receipt of 100 + 5 VAT
 * created today. Net is on one ex-VAT basis: 1,000 - 100 = 900 (not 1,000 - 105).
 * Client B (JPY books, no rate to AED): an invoice of 500 that is not yet due. Its open A/R is
 * unknown (null) but its overdue A/R is 0, so it is not counted in summary.unknownArCount, which
 * labels cashAtRisk (an overdue total).
 */
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function newClient(t: Tenant, name: string): Promise<string> {
  const r = await t.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function invoice(t: Tenant, companyId: string, unitPrice: number, dueDate: string) {
  const draft = await t.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "T152 Customer",
    date: new Date().toISOString().slice(0, 10),
    dueDate,
    placeOfSupplyEmirate: "dubai",
    lines: [
      { description: "Services", quantity: 1, unitPrice, vatRate: 0, vatSupplyType: "zero_rated" },
    ],
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
}

type Row = {
  companyId: string;
  money: {
    revenue90d: number | null;
    expenses90d: number | null;
    net90d: number | null;
    openAr: number | null;
    overdueAr: number | null;
  };
};

let shared: ReturnType<typeof build> | null = null;
const setup = () => (shared ??= build());
async function build() {
  const owner = await h.createTenant({ name: "T152 Firm", firmRole: "firm_owner" });
  const a = await newClient(owner, "T152 Client A");
  const b = await newClient(owner, "T152 Client B");
  const future = new Date(Date.now() + 60 * 86_400_000).toISOString().slice(0, 10);
  await invoice(owner, a, 1000, future);
  await invoice(owner, b, 500, future);
  await h.sql(
    `INSERT INTO receipts (company_id, amount, vat_amount, currency, posted, uploaded_by, created_at)
     VALUES ($1, 100, 5, 'AED', true, $2, now() AT TIME ZONE 'UTC')`,
    [a, owner.user.id]
  );
  await h.sql(`UPDATE companies SET base_currency = 'JPY' WHERE id = $1`, [b]);
  return { owner, a, b };
}

it("T-152: 90-day net takes receipts ex-VAT, the same basis as revenue", async () => {
  const { owner, a } = await setup();
  const vo = await owner.as.get("/api/firm/value-ops");
  expect(vo.status, vo.text).toBe(200);
  const row = (vo.body.clients as Row[]).find((c) => c.companyId === a)!;
  expect(row.money.revenue90d).toBeCloseTo(1000, 2);
  expect(row.money.expenses90d).toBeCloseTo(100, 2);
  expect(row.money.net90d).toBeCloseTo(900, 2);
});

it("T-152: a no-rate client whose invoices are not yet due is not an unknown cash-at-risk", async () => {
  const { owner, b } = await setup();
  const vo = await owner.as.get("/api/firm/value-ops");
  expect(vo.status, vo.text).toBe(200);
  const row = (vo.body.clients as Row[]).find((c) => c.companyId === b)!;
  expect(row.money.openAr).toBeNull();
  expect(row.money.overdueAr).toBe(0);
  expect(vo.body.summary.unknownArCount).toBe(0);
});
