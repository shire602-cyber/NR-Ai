/**
 * T-133: unknown firm A/R stays null and never breaks the firm screens.
 *
 * Client A (AED books): an overdue invoice of 500 = known overdue balance.
 * Client B (JPY books, no rate to AED): an overdue invoice = unknown overdue balance.
 * Client C (legacy invalid base currency "ZZZ"): fx.convert throws INVALID_CURRENCY; the client's
 * figure is unknown (null) and the firm list still answers 200 (it used to be a 500 for the firm).
 */
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function newClient(t: Tenant, name: string): Promise<string> {
  const r = await t.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function overdueInvoice(t: Tenant, companyId: string): Promise<void> {
  const draft = await t.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "T133 Customer",
    date: "2026-01-20",
    dueDate: "2026-02-01",
    placeOfSupplyEmirate: "dubai",
    lines: [
      {
        description: "Services",
        quantity: 1,
        unitPrice: 500,
        vatRate: 0,
        vatSupplyType: "zero_rated",
      },
    ],
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
}

let shared: ReturnType<typeof build> | null = null;
const setup = () => (shared ??= build());
async function build() {
  const owner = await h.createTenant({ name: "T133 Firm", firmRole: "firm_owner" });
  const a = await newClient(owner, "T133 Client A");
  const b = await newClient(owner, "T133 Client B");
  const c = await newClient(owner, "T133 Client C");
  await overdueInvoice(owner, a);
  await overdueInvoice(owner, b);
  await overdueInvoice(owner, c);
  await h.sql(`UPDATE companies SET base_currency = 'JPY' WHERE id = $1`, [b]);
  await h.sql(`UPDATE companies SET base_currency = 'ZZZ' WHERE id = $1`, [c]);
  return { owner, a, b, c };
}

it("T-133: an unknown overdue balance is null in healthScores factors, a known one is a number", async () => {
  const { owner, a, b, c } = await setup();
  const res = await owner.as.get("/api/firm/command-center/dashboard?skipCache=true");
  expect(res.status, res.text).toBe(200);
  const rows = res.body.healthScores as Array<{
    companyId: string;
    factors: { overdueBalance: number | null };
  }>;
  const by = (id: string) => rows.find((r) => r.companyId === id)!;
  expect(by(a).factors.overdueBalance).toBeCloseTo(500, 2);
  expect(by(b).factors.overdueBalance).toBeNull();
  expect(by(c).factors.overdueBalance).toBeNull();
});

it("T-133: /clients/health?by=overdue sorts unknown balances last in both directions", async () => {
  const { owner, a } = await setup();
  for (const dir of ["asc", "desc"]) {
    const res = await owner.as.get(`/api/firm/command-center/clients/health?by=overdue&dir=${dir}`);
    expect(res.status, res.text).toBe(200);
    const rows = res.body as Array<{ companyId: string }>;
    expect(rows).toHaveLength(3);
    expect(rows[0].companyId).toBe(a);
  }
});

it("T-133: a client with an invalid base currency does not break the firm list", async () => {
  const { owner, c } = await setup();
  for (const path of ["/api/firm/health", "/api/firm/overview", "/api/firm/clients"]) {
    const res = await owner.as.get(path);
    expect(res.status, `${path}: ${res.text}`).toBe(200);
  }
  const health = await owner.as.get("/api/firm/health");
  const row = (health.body.clients as any[]).find((x) => x.companyId === c);
  expect(row.arHealth.totalOutstanding).toBeNull();
});
