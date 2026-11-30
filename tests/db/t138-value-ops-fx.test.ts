/**
 * T-138 / T-137: firm value-ops money figures are AED. Revenue (the one firm definition: GL
 * revenue, ex-VAT, net of credit notes, journal date; `firmRevenueAed`) and expenses (90 days and
 * the CFO pack) are converted per client with fx.convert (null without a rate, never the raw
 * base-currency total labelled AED); the overdue invoice count comes from the settlement rule;
 * every brief says when its A/R impact is partial (`arUnknown`). The 90-day lane and the CFO pack
 * use the same revenue seam, so they reconcile.
 *
 * Fixture (all dated last month unless noted): each client has one paid invoice P (1,000 + 5%
 * VAT) and one overdue unpaid invoice O (400 + VAT); the AED client also has invoice N (200, 45
 * days ago) and a fully credited invoice B (400, credit note issued last month; nets to 0).
 * Receipts: 100 + 5 VAT each, in the client's own base currency. USD client: 1 USD = 3.6725 AED. JPY client: no rate to AED.
 */
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import { uaeToday } from "../../shared/uae-date";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

// The CFO pack and the value-ops lanes work on the Dubai calendar month. Freeze `Date` (timers and
// Postgres stay real) at the first minutes of a Dubai month, when the UTC date is still the
// previous month (the case that broke on 2026-12-01). T138_NOW overrides it to check other
// moments (mid-month, a quarter start such as 2027-01-01T08:00:00Z).
const NOW = new Date(process.env.T138_NOW ?? "2026-12-01T00:30:00+04:00");
beforeAll(() => {
  vi.useFakeTimers({ toFake: ["Date"], now: NOW });
});
afterAll(() => {
  vi.useRealTimers();
});

/** Day `day` of the previous Dubai calendar month. */
const lastMonth = (day: number) => {
  const [y, m] = uaeToday(NOW).split("-").map(Number);
  return new Date(Date.UTC(y, m - 2, day)).toISOString().slice(0, 10);
};

async function newClient(t: Tenant, name: string): Promise<string> {
  const r = await t.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function sentInvoice(
  t: Tenant,
  companyId: string,
  unitPrice: number,
  dates: { date: string; dueDate?: string } = { date: lastMonth(10), dueDate: lastMonth(12) }
): Promise<string> {
  const draft = await t.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "T138 Customer",
    ...dates,
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Services", quantity: 1, unitPrice, vatRate: 5 }],
  });
  expect(draft.status, draft.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
  return draft.body.id as string;
}

async function bankAccountId(companyId: string): Promise<string> {
  return (
    await h.sql(`SELECT id FROM accounts WHERE company_id = $1 AND code = '1020'`, [companyId])
  )[0].id;
}

let shared: ReturnType<typeof build> | null = null;
const setup = () => (shared ??= build());
async function build() {
  const owner = await h.createTenant({ name: "T138 Firm", firmRole: "firm_owner" });
  const aed = await newClient(owner, "T138 Client Aed");
  const usd = await newClient(owner, "T138 Client Usd");
  const jpy = await newClient(owner, "T138 Client Jpy");

  for (const id of [aed, usd, jpy]) {
    const p = await sentInvoice(owner, id, 1000);
    const pay = await owner.as.post(`/api/companies/${id}/invoices/${p}/payments`, {
      amount: 1050,
      date: lastMonth(20),
      paymentAccountId: await bankAccountId(id),
    });
    expect(pay.status, pay.text).toBe(201);
    const o = await sentInvoice(owner, id, 400);
    // A legacy 'overdue' status is still an open receivable to the settlement rule but not to a
    // raw `status in ('sent','partial')` count.
    if (id === aed) await h.sql(`UPDATE invoices SET status = 'overdue' WHERE id = $1`, [o]);
    await h.sql(
      `INSERT INTO receipts (company_id, amount, vat_amount, currency, posted, uploaded_by, created_at)
       VALUES ($1, 100, 5, $4, true, $2, $3::timestamp)`,
      [
        id,
        owner.user.id,
        `${lastMonth(15)}T09:00:00Z`,
        id === usd ? "USD" : id === jpy ? "JPY" : "AED",
      ]
    );
  }
  // N: dated 45 days ago, default due date: a second overdue invoice for the AED client.
  const fortyFiveAgo = uaeToday(new Date(NOW.getTime() - 45 * 86_400_000));
  await sentInvoice(owner, aed, 200, { date: fortyFiveAgo });
  const b = await sentInvoice(owner, aed, 400);
  const cn = await owner.as.post(`/api/companies/${aed}/credit-notes`, {
    invoiceId: b,
    date: lastMonth(21),
  });
  expect(cn.status, cn.text).toBe(201);
  const issued = await owner.as.post(`/api/credit-notes/${cn.body.id}/issue`, {});
  expect(issued.status, issued.text).toBe(200);

  await h.sql(`UPDATE companies SET base_currency = 'USD' WHERE id = $1`, [usd]);
  await h.sql(`UPDATE companies SET base_currency = 'JPY' WHERE id = $1`, [jpy]);
  await h.sql(
    `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate_type, rate, date)
     VALUES ($1, 'USD', 'AED', 'spot', 3.6725, $2::timestamp)`,
    [usd, lastMonth(1)]
  );
  return { owner, aed, usd, jpy };
}

type Row = {
  companyId: string;
  money: {
    revenue90d: number | null;
    expenses90d: number | null;
    net90d: number | null;
  };
  workload: { whatsappQueueItems: number };
};

it("90-day revenue and expenses are AED: converted for a USD client, null without a rate", async () => {
  const { owner, aed, usd, jpy } = await setup();
  const vo = await owner.as.get("/api/firm/value-ops");
  expect(vo.status, vo.text).toBe(200);
  const row = (id: string) => (vo.body.clients as Row[]).find((c) => c.companyId === id)!;

  // GL revenue ex-VAT: P 1,000 + O 400 + N 200 + B 400 - credit note 400 = 1,600 (VAT excluded,
  // the credited invoice nets to 0, unpaid invoices count as invoiced revenue).
  expect(row(aed).money.revenue90d).toBeCloseTo(1600, 2);
  expect(row(aed).money.expenses90d).toBeCloseTo(100, 2);
  expect(row(aed).money.net90d).toBeCloseTo(1500, 2);

  // (P 1,000 + O 400) USD x 3.6725, not the raw figure labelled AED.
  expect(row(usd).money.revenue90d).toBeCloseTo(5141.5, 1);
  expect(row(usd).money.expenses90d).toBeCloseTo(367.25, 1);
  expect(row(usd).money.net90d).toBeCloseTo(4774.25, 1);

  // No rate to AED: unknown (null), never 0 and never the raw JPY figure.
  expect(row(jpy).money.revenue90d).toBeNull();
  expect(row(jpy).money.expenses90d).toBeNull();
  expect(row(jpy).money.net90d).toBeNull();

  // The CFO-pack lane is partial for the unknown client and says so.
  const lane = vo.body.opportunities.find((o: { lane: string }) => o.lane === "monthly_cfo_pack");
  expect(lane.count).toBe(3);
  expect(lane.unknownCount).toBe(1);
  expect(lane.impactAed).toBeCloseTo(1500 + 4774.25, 1);
});

it("overdue invoice count follows the settlement rule, not raw invoice status", async () => {
  const { owner, aed, usd } = await setup();
  const vo = await owner.as.get("/api/firm/value-ops");
  const row = (id: string) => (vo.body.clients as Row[]).find((c) => c.companyId === id)!;
  // AED client: O (status 'overdue') and N are open and overdue (2); B is fully credited so it
  // is not. A raw status in ('sent','partial') count sees only N. Queue = 2 overdue invoices + 1 "no outbound in 30 days".
  expect(row(aed).workload.whatsappQueueItems).toBe(3);
  expect(row(usd).workload.whatsappQueueItems).toBe(2);
});

it("cash_recovery carries unknownCount for the client with no rate", async () => {
  const { owner } = await setup();
  const vo = await owner.as.get("/api/firm/value-ops");
  const lane = vo.body.opportunities.find((o: { lane: string }) => o.lane === "cash_recovery");
  expect(lane.unknownCount).toBe(1);
  expect(lane.count).toBe(3);
});

it("the action brief says it is partial and rates the unknown client medium with arUnknown", async () => {
  const { owner, aed, usd, jpy } = await setup();
  const res = await owner.as.get("/api/firm/value-ops/action-brief");
  expect(res.status, res.text).toBe(200);
  const brief = (id: string) =>
    res.body.clientBriefs.find((b: { companyId: string }) => b.companyId === id);

  expect(brief(jpy).arUnknown).toBe(true);
  expect(brief(jpy).priority).toBe("medium");
  expect(brief(aed).arUnknown).toBe(false);
  expect(brief(usd).arUnknown).toBe(false);

  const move = res.body.operatingMoves.find((m: { lane: string }) => m.lane === "cash_recovery");
  expect(move.metric).toContain("excluding 1 clients with no exchange rate");
  expect(res.body.summary[0]).toContain("excluding 1 clients with no exchange rate");
});

it("the CFO pack converts a USD client to AED and states unknown for the JPY client", async () => {
  const { owner, usd, jpy } = await setup();
  const u = await owner.as.get(`/api/firm/value-ops/clients/${usd}/cfo-pack`);
  expect(u.status, u.text).toBe(200);
  // Last month, ex-VAT: P 1,000 + O 400 = 1,400 USD x 3.6725; receipts 100 USD (ex-VAT) x 3.6725. The
  // same revenue as the 90-day lane figure for this client (it has nothing older).
  expect(u.body.metrics.revenue).toBeCloseTo(5141.5, 1);
  expect(u.body.metrics.expenses).toBeCloseTo(367.25, 1);
  expect(u.body.metrics.net).toBeCloseTo(4774.25, 1);
  expect(u.body.narrative[0]).not.toContain("1,470");

  const j = await owner.as.get(`/api/firm/value-ops/clients/${jpy}/cfo-pack`);
  expect(j.status, j.text).toBe(200);
  expect(j.body.metrics.revenue).toBeNull();
  expect(j.body.metrics.expenses).toBeNull();
  expect(j.body.metrics.net).toBeNull();
  const text = (j.body.narrative as string[]).join(" ");
  expect(text).not.toContain("1,470");
  expect(text).not.toMatch(/AED 0\b/);
  expect(text).toContain("Revenue for the month cannot be stated in AED");
  expect(j.body.nextActions).toContain(
    "Prioritize collections on overdue AR (amount unknown: no exchange rate to AED)."
  );
  // Unknown is not "no activity": the missing-documents request is not raised.
  expect(j.body.nextActions.join(" ")).not.toContain("Request missing bank statements");
});

it("a JPY growth opportunity is exactly medium", async () => {
  const { owner, jpy } = await setup();
  const refresh = await owner.as.post("/api/firm/growth-opportunities/refresh", {});
  expect(refresh.status, refresh.text).toBe(200);
  const j = (
    refresh.body.opportunities as Array<{
      companyId: string;
      opportunityType: string;
      priority: string;
    }>
  ).find((o) => o.companyId === jpy && o.opportunityType === "service_ar");
  expect(j, "JPY service_ar opportunity").toBeTruthy();
  expect(j!.priority).toBe("medium");
});

it("T-137: the 90-day revenue window ends today, so a post-dated journal is not counted", async () => {
  const { owner, aed } = await setup();
  const id = await sentInvoice(owner, aed, 700);
  // The API refuses a far-future invoice date, so post-date the journal entry itself.
  const moved = await h.sql(
    `UPDATE journal_entries SET date = now() + interval '40 days'
      WHERE company_id = $1 AND source_id = $2 RETURNING id`,
    [aed, id]
  );
  expect(moved.length).toBeGreaterThan(0);
  const vo = await owner.as.get("/api/firm/value-ops");
  expect(vo.status, vo.text).toBe(200);
  const row = (vo.body.clients as Row[]).find((c) => c.companyId === aed)!;
  // Still the 1,600 of the fixture: the 700 invoice is dated in the future.
  expect(row.money.revenue90d).toBeCloseTo(1600, 2);
});

async function addReceipt(companyId: string, userId: string, source: string | null) {
  // Bulk OCR (firm-bulk.routes.ts) writes rate 1, base = face amount and no rate source; the
  // receipts routes write source 'lookup' or 'manual' on every resolved rate.
  const [r] = await h.sql(
    `INSERT INTO receipts (company_id, amount, vat_amount, currency, exchange_rate, base_currency_amount,
                           exchange_rate_source, posted, uploaded_by, created_at)
     VALUES ($1, 5000, 0, 'EUR', 1, 5000, $4, true, $2, $3::timestamp) RETURNING id`,
    [companyId, userId, `${lastMonth(16)}T09:00:00Z`, source]
  );
  return r.id as string;
}

it("T-145: an unrated foreign receipt (bulk OCR shape) makes expenses unknown, not face value", async () => {
  const { owner, aed } = await setup();
  const id = await addReceipt(aed, owner.user.id, null);
  try {
    const vo = await owner.as.get("/api/firm/value-ops");
    expect(vo.status, vo.text).toBe(200);
    const row = (vo.body.clients as Row[]).find((c) => c.companyId === aed)!;
    expect(row.money.expenses90d).toBeNull();
    expect(row.money.net90d).toBeNull();
    const lane = vo.body.opportunities.find((o: { lane: string }) => o.lane === "monthly_cfo_pack");
    expect(lane.unknownCount).toBe(2);
    // Only the USD client is known: the AED client is excluded, not counted at face value.
    expect(lane.impactAed).toBeCloseTo(4774.25, 1);
  } finally {
    await h.sql(`DELETE FROM receipts WHERE id = $1`, [id]);
  }
  const after = await owner.as.get("/api/firm/value-ops");
  const back = (after.body.clients as Row[]).find((c) => c.companyId === aed)!;
  expect(back.money.expenses90d).toBeCloseTo(100, 2);
});

it("T-145: a foreign receipt with a manual rate of 1 stays resolved", async () => {
  const { owner, aed } = await setup();
  const id = await addReceipt(aed, owner.user.id, "manual");
  try {
    const vo = await owner.as.get("/api/firm/value-ops");
    const row = (vo.body.clients as Row[]).find((c) => c.companyId === aed)!;
    expect(row.money.expenses90d).toBeCloseTo(5100, 2);
  } finally {
    await h.sql(`DELETE FROM receipts WHERE id = $1`, [id]);
  }
});
