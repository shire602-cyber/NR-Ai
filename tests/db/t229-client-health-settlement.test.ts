/**
 * T-229: /api/firm/analytics/client-health-summary counts overdue invoices by the settlement rule
 * (the one the firm A/R screens use), not by raw invoice status.
 *
 *   Client A: invoice fully paid, status left as 'sent'      -> not overdue (healthy)
 *   Client B: invoice fully credit-noted, status left 'sent' -> not overdue (healthy)
 *   Client C: invoice with no due date, dated 40 days ago     -> overdue (due = date + 30)
 *             invoice with no due date, dated 20 days ago     -> not overdue
 * The old handler counted every 'sent'/'partial' invoice with a due date in the past: it counted A
 * and B and missed C's invoice that has no due date.
 */
import { expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const iso = (daysAgo: number) =>
  new Date(Date.now() - daysAgo * 86_400_000).toISOString().slice(0, 10);

async function issue(t: Tenant, companyId: string, price: number, date: string, dueDate?: string) {
  const draft = await t.as.post(`/api/companies/${companyId}/invoices`, {
    customerName: "T229 Customer",
    date,
    ...(dueDate ? { dueDate } : {}),
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Services", quantity: 1, unitPrice: price, vatRate: 5 }],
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

it("client health counts overdue invoices by the settlement rule", async () => {
  const owner = await h.createTenant({ name: "T229 Firm", firmRole: "firm_owner" });
  const a = await newClient(owner, "T229 A");
  const b = await newClient(owner, "T229 B");
  const c = await newClient(owner, "T229 C");

  // A: paid in full, status forced back to 'sent'.
  const invA = await issue(owner, a, 1000, "2026-01-20", "2026-02-01");
  const bank = await accountByCode({ ...owner, company: { id: a } } as Tenant, "1020");
  const pay = await owner.as.post(`/api/companies/${a}/invoices/${invA}/payments`, {
    date: "2026-01-25",
    method: "bank",
    paymentAccountId: bank.id,
    amount: 1050,
  });
  expect(pay.status, pay.text).toBe(201);
  await h.sql(`UPDATE invoices SET status = 'sent' WHERE id = $1`, [invA]);

  // B: credited in full, status forced back to 'sent'.
  const invB = await issue(owner, b, 1000, "2026-01-20", "2026-02-01");
  const cn = await owner.as.post(`/api/companies/${b}/invoices/${invB}/credit-note`, {
    date: "2026-01-20",
  });
  expect(cn.status, cn.text).toBe(201);
  await h.sql(`UPDATE invoices SET status = 'sent' WHERE id = $1`, [invB]);

  // C: no due date; 40 days old is overdue, 20 days old is not.
  const old = await issue(owner, c, 1000, iso(40));
  const recent = await issue(owner, c, 1000, iso(20));
  await h.sql(`UPDATE invoices SET due_date = NULL WHERE id = ANY($1::uuid[])`, [[old, recent]]);

  const { receivablesByCompany } = await import("../../server/reporting/firm-receivables");
  const ar = await receivablesByCompany([a, b, c]);
  expect(ar.get(a)?.overdueCount ?? 0).toBe(0);
  expect(ar.get(b)?.overdueCount ?? 0).toBe(0);
  expect(ar.get(c)?.overdueCount).toBe(1);

  const res = await owner.as.get("/api/firm/analytics/client-health-summary");
  expect(res.status, res.text).toBe(200);
  expect(res.body.healthDistribution).toEqual({ healthy: 2, attention: 1, critical: 0 });
  expect(res.body.topIssues).toEqual([{ type: "overdue_invoices", count: 1, affectedClients: 1 }]);
});
