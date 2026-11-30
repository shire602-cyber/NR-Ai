/**
 * T-132: firm value-ops and growth read A/R from the settlement rule (firm-receivables), not raw
 * invoices.total, and an unknown figure (no rate to AED) is null, never 0 or the raw total.
 *
 * AED client: invoice A 1,050 (400 paid), invoice B 420 fully credited; open 650, overdue 650.
 * USD client: one overdue invoice of 1,050 USD at 3.6725. JPY client: 1,050 JPY, no rate.
 */
import { expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function newClient(t: Tenant, name: string): Promise<string> {
  const r = await t.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function overdueInvoice(t: Tenant, companyId: string, unitPrice = 1000): Promise<string> {
  const draft = await t.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "T132 Customer",
    date: "2026-01-20",
    dueDate: "2026-02-01",
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Services", quantity: 1, unitPrice, vatRate: 5 }],
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
  return draft.body.id as string;
}

// One firm for the whole file: firm owners see every firm client, so totals would accumulate.
let shared: ReturnType<typeof build> | null = null;
const setup = () => (shared ??= build());
async function build() {
  const owner = await h.createTenant({ name: "T132 Firm", firmRole: "firm_owner" });
  const aed = await newClient(owner, "T132 Client Aed");
  const usd = await newClient(owner, "T132 Client Usd");
  const jpy = await newClient(owner, "T132 Client Jpy");

  const a = await overdueInvoice(owner, aed);
  const b = await overdueInvoice(owner, aed, 400);
  await overdueInvoice(owner, usd);
  await overdueInvoice(owner, jpy);

  const bank = (
    await h.sql(`SELECT id FROM accounts WHERE company_id = $1 AND code = '1020'`, [aed])
  )[0];
  const pay = await owner.as.post(`/api/companies/${aed}/invoices/${a}/payments`, {
    amount: 400,
    date: "2026-01-25",
    paymentAccountId: bank.id,
  });
  expect(pay.status, pay.text).toBe(201);
  const cn = await owner.as.post(`/api/companies/${aed}/credit-notes`, {
    invoiceId: b,
    date: "2026-01-26",
  });
  expect(cn.status, cn.text).toBe(201);
  const issued = await owner.as.post(`/api/credit-notes/${cn.body.id}/issue`, {});
  expect(issued.status, issued.text).toBe(200);

  await h.sql(`UPDATE companies SET base_currency = 'USD' WHERE id = $1`, [usd]);
  await h.sql(`UPDATE companies SET base_currency = 'JPY' WHERE id = $1`, [jpy]);
  await h.sql(
    `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate_type, rate, date)
     VALUES ($1, 'USD', 'AED', 'spot', 3.6725, now() AT TIME ZONE 'UTC')`,
    [usd]
  );
  return { owner, aed, usd, jpy };
}

it("value-ops cash at risk equals the firm overview figure and is partial for the JPY client", async () => {
  const { owner, aed, usd, jpy } = await setup();
  const overview = await owner.as.get("/api/firm/overview");
  expect(overview.status, overview.text).toBe(200);
  expect(overview.body.unknownArCount).toBe(1);

  const vo = await owner.as.get("/api/firm/value-ops");
  expect(vo.status, vo.text).toBe(200);
  // 650 (partial payment and credit note respected) + 1,050 USD x 3.6725.
  expect(vo.body.summary.cashAtRisk).toBeCloseTo(overview.body.overdueAr, 2);
  expect(vo.body.summary.cashAtRisk).toBeCloseTo(650 + 3856.13, 1);
  expect(vo.body.summary.unknownArCount).toBe(1);

  const row = (id: string) =>
    vo.body.clients.find((c: { companyId: string }) => c.companyId === id);
  expect(row(aed).money.overdueAr).toBeCloseTo(650, 2);
  expect(row(aed).money.openAr).toBeCloseTo(650, 2);
  expect(row(usd).money.overdueAr).toBeCloseTo(3856.13, 1);
  expect(row(jpy).money.overdueAr).toBeNull();
  expect(row(jpy).money.openAr).toBeNull();

  // The JPY client still gets a collection action, with no AED impact stated.
  const cash = vo.body.actions.filter(
    (x: { lane: string; companyId: string }) => x.lane === "cash_recovery" && x.companyId === jpy
  );
  expect(cash).toHaveLength(1);
  expect(cash[0].impactAed).toBeNull();
});

it("the CFO pack narrative does not state an AED figure for a no-rate client", async () => {
  const { owner, jpy, aed } = await setup();
  const j = await owner.as.get(`/api/firm/value-ops/clients/${jpy}/cfo-pack`);
  expect(j.status, j.text).toBe(200);
  expect(j.body.metrics.openAr).toBeNull();
  expect(j.body.metrics.overdueAr).toBeNull();
  expect(j.body.narrative.join(" ")).not.toContain("AED 1,050");
  expect(j.body.narrative.join(" ")).not.toMatch(/AED 0 overdue/);
  const a = await owner.as.get(`/api/firm/value-ops/clients/${aed}/cfo-pack`);
  expect(a.status, a.text).toBe(200);
  expect(a.body.metrics.openAr).toBeCloseTo(650, 2);
});

it("growth carries null open AR for the JPY client, not 0 or the raw total", async () => {
  const { owner, jpy, aed } = await setup();
  const refresh = await owner.as.post("/api/firm/growth-opportunities/refresh", {});
  expect(refresh.status, refresh.text).toBe(200);
  const list = refresh.body.opportunities as Array<{
    companyId: string;
    opportunityType: string;
    reason: string;
    priority: string;
    metadata: { openAr: number | null };
  }>;
  const j = list.find((o) => o.companyId === jpy && o.opportunityType === "service_ar");
  expect(j, "JPY service_ar opportunity").toBeTruthy();
  expect(j!.metadata.openAr).toBeNull();
  expect(j!.reason).not.toContain("1,050");
  expect(j!.priority).not.toBe("low");
  const a = list.find((o) => o.companyId === aed && o.opportunityType === "service_ar");
  expect(a!.metadata.openAr).toBeCloseTo(650, 2);
});
