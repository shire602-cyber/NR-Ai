/**
 * T-125: an unknown A/R figure is null (never 0) on every firm screen, and a total that skips
 * unknowns says it is partial.
 *
 * Client USD has USD books with a USD->AED rate (3.6725); client JPY has JPY books and no rate.
 * Each has one overdue invoice of 1,000 + 5% VAT = 1,050 in its base currency.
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
    customerName: "T125 Customer",
    date: "2026-01-20",
    dueDate: "2026-02-01",
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Services", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
}

// One firm for the whole file: firm owners see every firm client, so totals would accumulate.
let shared: ReturnType<typeof build> | null = null;
const setup = () => (shared ??= build());
async function build() {
  const owner = await h.createTenant({ name: "T125 Firm", firmRole: "firm_owner" });
  const usd = await newClient(owner, "T125 Client Usd");
  const jpy = await newClient(owner, "T125 Client Jpy");
  await overdueInvoice(owner, usd);
  await overdueInvoice(owner, jpy);
  await h.sql(`UPDATE companies SET base_currency = 'USD' WHERE id = $1`, [usd]);
  await h.sql(`UPDATE companies SET base_currency = 'JPY' WHERE id = $1`, [jpy]);
  await h.sql(
    `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate_type, rate, date)
     VALUES ($1, 'USD', 'AED', 'spot', 3.6725, now() AT TIME ZONE 'UTC')`,
    [usd]
  );
  return { owner, usd, jpy };
}

// 1,050 USD x 3.6725 = 3,856.125 AED
const USD_AED = 3856.13;

it("the firm overview total is the USD figure only and says one client is unknown", async () => {
  const { owner } = await setup();
  const overview = await owner.as.get("/api/firm/overview");
  expect(overview.status, overview.text).toBe(200);
  expect(overview.body.overdueAr).toBeCloseTo(USD_AED, 1);
  expect(overview.body.unknownArCount).toBe(1);
});

it("client stats carry null for the client with no rate and a known open invoice count", async () => {
  const { owner, usd, jpy } = await setup();
  const list = await owner.as.get("/api/firm/clients");
  expect(list.status, list.text).toBe(200);
  const u = list.body.find((c: { id: string }) => c.id === usd);
  const j = list.body.find((c: { id: string }) => c.id === jpy);
  expect(u.outstandingAr).toBeCloseTo(USD_AED, 1);
  expect(j.outstandingAr).toBeNull();
  expect(j.overdueAr).toBeNull();
  expect(j.openInvoiceCount).toBe(1);

  // Unknown sorts last in both directions.
  for (const order of ["asc", "desc"]) {
    const sorted = await owner.as.get(`/api/firm/clients?sort=outstandingAr&order=${order}`);
    expect(sorted.status, sorted.text).toBe(200);
    const ids = sorted.body.map((c: { id: string }) => c.id);
    expect(ids.indexOf(jpy), order).toBe(ids.length - 1);
  }
});

it("the command centre total is partial and reports the unknown client count", async () => {
  const { owner, jpy } = await setup();
  const cc = await owner.as.get("/api/firm/command-center/dashboard?skipCache=true");
  expect(cc.status, cc.text).toBe(200);
  expect(cc.body.summary.totalOutstandingAr).toBeCloseTo(USD_AED, 1);
  expect(cc.body.summary.unknownArCount).toBe(1);
  const row = JSON.stringify(cc.body);
  expect(row).not.toContain("AED 0 overdue");
  expect(row).toContain(jpy);
});

it("the bookkeeper dashboard keeps the collection label and a null exposure for the JPY client", async () => {
  const { owner, jpy } = await setup();
  const res = await owner.as.get("/api/firm/bookkeeper-dashboard");
  expect(res.status, res.text).toBe(200);
  const c = (res.body.clients as any[]).find((x) => x.companyId === jpy || x.id === jpy);
  expect(c.bookkeeping.openAr).toBeNull();
  expect(c.bookkeeping.overdueInvoiceCount).toBe(1);
  expect(c.intervention.exposureAed).toBeNull();

  const { buildBookkeeperIntervention } = await import("../../server/routes/firm/shared");
  const base = {
    priority: "on_track" as const,
    nextBestAction: "Continue",
    assignedStaffCount: 1,
    vatDaysTilDue: null,
    ctDaysTilDue: null,
    vatBlockers: [],
    ctBlockers: [],
    bookkeepingBlockers: [],
    accountingBlockers: [],
    closeProgress: 100,
    overdueInvoiceCount: 1,
    missingCustomerTrnCount: 0,
    unpostedReceiptCount: 0,
    unreconciledBankCount: 0,
    daysSinceActivity: 1,
    noOperatingDocs: false,
    discrepancy: 0,
  };
  const unknown = buildBookkeeperIntervention({ ...base, openAr: null });
  expect(unknown.title).toBe("Payment collection drag");
  expect(unknown.exposureAed).toBeNull();
  expect(buildBookkeeperIntervention({ ...base, openAr: 0 }).title).not.toBe(
    "Payment collection drag"
  );
});
