/**
 * T-117: command-centre client revenue is AED (fx.convert, integer fils), null without a rate,
 * ranked last in both directions, and the firm total says it is partial.
 *
 * AED client: 500 paid. USD client (USD books, USD->AED 3.6725): 1,000 paid = 3,672.50 AED.
 * JPY client (JPY books, no rate): 1,000 paid = unknown.
 */
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function newClient(t: Tenant, name: string): Promise<string> {
  const r = await t.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function paidInvoice(t: Tenant, companyId: string, amount: number): Promise<void> {
  const draft = await t.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "T117 Customer",
    date: "2026-01-20",
    dueDate: "2026-02-01",
    placeOfSupplyEmirate: "dubai",
    lines: [
      {
        description: "Services",
        quantity: 1,
        unitPrice: amount,
        vatRate: 0,
        vatSupplyType: "zero_rated",
      },
    ],
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
  await h.sql(`UPDATE invoices SET status = 'paid' WHERE id = $1`, [draft.body.id]);
}

// One firm for the whole file: firm owners see every firm client in the shared test DB.
let shared: ReturnType<typeof build> | null = null;
const setup = () => (shared ??= build());
async function build() {
  const owner = await h.createTenant({ name: "T117 Firm", firmRole: "firm_owner" });
  const aed = await newClient(owner, "T117 Client Aed");
  const usd = await newClient(owner, "T117 Client Usd");
  const jpy = await newClient(owner, "T117 Client Jpy");
  await paidInvoice(owner, aed, 500);
  await paidInvoice(owner, usd, 1000);
  await paidInvoice(owner, jpy, 1000);
  await h.sql(`UPDATE companies SET base_currency = 'USD' WHERE id = $1`, [usd]);
  await h.sql(`UPDATE companies SET base_currency = 'JPY' WHERE id = $1`, [jpy]);
  await h.sql(
    `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate_type, rate, date)
     VALUES ($1, 'USD', 'AED', 'spot', 3.6725, now() AT TIME ZONE 'UTC')`,
    [usd]
  );
  return { owner, aed, usd, jpy };
}

type Row = { companyId: string; revenue: number | null };

it("converts each client's revenue to AED and ranks the USD client first", async () => {
  const { owner, aed, usd, jpy } = await setup();
  const res = await owner.as.get("/api/firm/command-center/clients/health?by=revenue&dir=desc");
  expect(res.status, res.text).toBe(200);
  const rows = res.body as Row[];
  const by = (id: string) => rows.find((r) => r.companyId === id)!;
  expect(by(usd).revenue).toBeCloseTo(3672.5, 2);
  expect(by(aed).revenue).toBeCloseTo(500, 2);
  expect(by(jpy).revenue).toBeNull();
  const ids = rows.map((r) => r.companyId);
  expect(ids.indexOf(usd)).toBeLessThan(ids.indexOf(aed));
});

it("puts the client with no rate last in both directions", async () => {
  const { owner, jpy } = await setup();
  for (const dir of ["asc", "desc"]) {
    const res = await owner.as.get(`/api/firm/command-center/clients/health?by=revenue&dir=${dir}`);
    expect(res.status, res.text).toBe(200);
    const ids = (res.body as Row[]).map((r) => r.companyId);
    expect(ids.indexOf(jpy), dir).toBe(ids.length - 1);
  }
});

it("the dashboard revenue total is the known clients only and counts the unknown one", async () => {
  const { owner } = await setup();
  const res = await owner.as.get("/api/firm/command-center/dashboard?skipCache=true");
  expect(res.status, res.text).toBe(200);
  expect(res.body.summary.totalRevenue).toBeCloseTo(4172.5, 2);
  expect(res.body.summary.unknownRevenueCount).toBe(1);
});
