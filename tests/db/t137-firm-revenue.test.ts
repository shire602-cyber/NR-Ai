/**
 * T-137: one definition of the firm "Revenue" figure: GL revenue (income accounts, ex-VAT, net of
 * credit notes, closing entries excluded) in each client's base currency, converted to AED with
 * fx.convert per client. No rate = null (never 0), and the firm total says it is partial.
 *
 * Client A (AED books): a USD invoice 100 + 5% VAT at 3.67, paid through the payments route
 *   (invoices.recordPayment) = 367 AED revenue (the VAT is not revenue); an AED invoice of 200
 *   + VAT fully credit-noted = 0; an unpaid AED invoice of 50 = 50 (invoiced revenue).
 * Client B (USD books, USD->AED 3.6725): zero-rated invoice 1,000 = 3,672.50 AED.
 * Client C (JPY books, no rate): invoice 1,000 = unknown.
 */
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-01-20";

async function newClient(t: Tenant, name: string): Promise<string> {
  const r = await t.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function issue(
  t: Tenant,
  companyId: string,
  line: Record<string, unknown>,
  other: Record<string, unknown> = {}
): Promise<string> {
  // T-201b: issue books the official (CBUAE) rate at the tax point. The USD fixture means 3.67,
  // so seed that as the official rate for the issue date; otherwise it issues at the 3.6725 peg
  // and the 417 / 4,089.5 revenue tie-out below shifts by the rate difference, not by a bug.
  if (typeof other.currency === "string" && other.exchangeRate !== undefined) {
    await h.sql("DELETE FROM exchange_rates WHERE company_id IS NULL AND base_currency = $1", [
      other.currency,
    ]);
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate, date, source)
       VALUES (NULL, $1, 'AED', $2, $3, 'cbuae')`,
      [other.currency, other.exchangeRate, date]
    );
  }
  const draft = await t.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "T137 Customer",
    date,
    dueDate: "2026-02-01",
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Services", quantity: 1, ...line }],
    ...other,
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
  return draft.body.id as string;
}

const zeroRated = (unitPrice: number) => ({ unitPrice, vatRate: 0, vatSupplyType: "zero_rated" });

let shared: ReturnType<typeof build> | null = null;
const setup = () => (shared ??= build());
async function build() {
  const owner = await h.createTenant({ name: "T137 Firm", firmRole: "firm_owner" });
  const a = await newClient(owner, "T137 Client A");
  const b = await newClient(owner, "T137 Client B");
  const c = await newClient(owner, "T137 Client C");

  // A: USD invoice with VAT, paid in full through the payments route (invoices.recordPayment).
  const usdInvoice = await issue(
    owner,
    a,
    { unitPrice: 100, vatRate: 5 },
    {
      currency: "USD",
      exchangeRate: 3.67,
    }
  );
  const [bank] = await h.sql<{ id: string }>(
    `SELECT id FROM accounts WHERE company_id = $1 AND code = '1020'`,
    [a]
  );
  const paid = await owner.as.post(`/api/companies/${a}/invoices/${usdInvoice}/payments`, {
    date,
    amount: 105,
    exchangeRate: 3.67,
    paymentAccountId: bank.id,
  });
  expect(paid.status, paid.text).toBe(201);
  // A: AED invoice with VAT, credit-noted in full.
  const credited = await issue(owner, a, { unitPrice: 200, vatRate: 5 });
  const note = await owner.as.post(`/api/companies/${a}/invoices/${credited}/credit-note`, {
    date,
  });
  expect(note.status, note.text).toBe(201);
  // A: AED invoice, unpaid.
  await issue(owner, a, zeroRated(50));

  await issue(owner, b, zeroRated(1000));
  await issue(owner, c, zeroRated(1000));
  await h.sql(`UPDATE companies SET base_currency = 'USD' WHERE id = $1`, [b]);
  await h.sql(`UPDATE companies SET base_currency = 'JPY' WHERE id = $1`, [c]);
  await h.sql(
    `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate_type, rate, date)
     VALUES ($1, 'USD', 'AED', 'spot', 3.6725, now() AT TIME ZONE 'UTC')`,
    [b]
  );
  return { owner, a, b, c, ids: [a, b, c] };
}

it("T-137: client revenue is GL revenue ex-VAT net of credit notes, in AED", async () => {
  const { owner, a, b, c } = await setup();
  const res = await owner.as.get("/api/firm/command-center/clients/health?by=revenue&dir=desc");
  expect(res.status, res.text).toBe(200);
  const rows = res.body as Array<{ companyId: string; revenue: number | null }>;
  const by = (id: string) => rows.find((r) => r.companyId === id)!;
  // 100 USD x 3.67 (VAT 5 USD is not revenue) + 0 (credit-noted) + 50 unpaid.
  expect(by(a).revenue).toBeCloseTo(417, 2);
  expect(by(b).revenue).toBeCloseTo(3672.5, 2);
  expect(by(c).revenue).toBeNull();
});

it("T-137: the firm total is the known clients and says it is partial", async () => {
  const { owner } = await setup();
  const res = await owner.as.get("/api/firm/command-center/dashboard?skipCache=true");
  expect(res.status, res.text).toBe(200);
  expect(res.body.summary.totalRevenue).toBeCloseTo(4089.5, 2);
  expect(res.body.summary.unknownRevenueCount).toBe(1);
});

it("T-137: the period metric uses the same numbers for its journal-date range", async () => {
  const { ids } = await setup();
  const { fetchPeriodMetric } = await import("../../server/services/firm-command-center.service");
  const jan = await fetchPeriodMetric(ids, {
    start: new Date(2026, 0, 1),
    end: new Date(2026, 1, 1),
  });
  expect(jan.revenue).toBeCloseTo(4089.5, 2);
  expect(jan.revenueUnknownCount).toBe(1);
  // The invoices were created today (createdAt); only the journal date places them in January.
  const feb = await fetchPeriodMetric(ids, {
    start: new Date(2026, 1, 1),
    end: new Date(2026, 2, 1),
  });
  expect(feb.revenue).toBe(0);
  expect(feb.revenueUnknownCount).toBe(0);
});
