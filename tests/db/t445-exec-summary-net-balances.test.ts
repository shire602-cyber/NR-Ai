/**
 * T-445: the executive summary's receivables and payables are net of unapplied credits, so they
 * tie to the dashboard (`outstanding`, `outstandingPayables`) and to GL 1040 / 2010 (D5c rule).
 *
 * Open invoice 1,050 with an unapplied credit note of 105 (no original invoice) → A/R 945.
 * Open bill 1,050 with an unapplied debit note of 105 (not applied to the bill) → A/P 945.
 * Before the fix the summary showed the gross document total (1,050) for both.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
let t: Tenant;
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));
const base = () => `/api/companies/${t.company.id}`;

async function gl(code: string, side: "debit" | "credit") {
  const [r] = await h.sql<{ d: string; c: string }>(
    `SELECT COALESCE(SUM(ROUND(jl.debit * 100)), 0)::bigint AS d,
            COALESCE(SUM(ROUND(jl.credit * 100)), 0)::bigint AS c
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = $2`,
    [t.company.id, code]
  );
  const fils = side === "debit" ? Number(r.d) - Number(r.c) : Number(r.c) - Number(r.d);
  return fils / 100;
}

beforeAll(async () => {
  t = await h.createTenant();
  const contact = await t.as.post(`${base()}/customer-contacts`, { name: "Acme LLC" });
  expect(contact.status, contact.text).toBeLessThan(300);

  // A/R: invoice 1,050 (1,000 + 5% VAT), then a credit note of 105 that is left unapplied.
  const inv = await t.as.post(`${base()}/invoices`, {
    customerName: "Acme LLC",
    contactId: contact.body.id,
    date: daysAgo(20),
    dueDate: daysAgo(5),
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  const sent = await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" });
  expect(sent.status, sent.text).toBe(200);
  const cn = await t.as.post(`${base()}/invoices/${inv.body.id}/credit-note`, {
    lines: [{ description: "Goodwill", quantity: 1, unitPrice: 100, vatRate: 5 }],
  });
  expect(cn.status, cn.text).toBe(201);
  // Detach it from the invoice: a credit note with no original invoice settles nothing.
  await h.sql(`UPDATE invoices SET original_invoice_id = NULL WHERE id = $1`, [cn.body.id]);

  // A/P: bill 1,050, then a debit note of 105 that is left unapplied.
  const vendor = await t.as.post(`${base()}/vendors`, {
    name: "Acme Hosting LLC",
    trn: "100000000000003",
  });
  expect(vendor.status, vendor.text).toBeLessThan(300);
  const bill = await t.as.post(`${base()}/bills`, {
    vendor_name: "Acme Hosting LLC",
    vendor_trn: "100000000000003",
    bill_number: "B-445",
    bill_date: daysAgo(20),
    due_date: daysAgo(5),
    line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 5 }],
  });
  expect(bill.status, bill.text).toBe(200);
  const appr = await t.as.post(`/api/bills/${bill.body.id}/approve`, {});
  expect(appr.status, appr.text).toBe(200);
  const dn = await t.as.post(`${base()}/debit-notes`, {
    bill_id: bill.body.id,
    note_date: daysAgo(12),
    reason: "Service credit",
    lines: [{ description: "Downtime", amount: 100, vat_rate: 5 }],
  });
  expect(dn.status, dn.text).toBe(201);
});

describe("T-445 executive summary net A/R and A/P", () => {
  it("receivables and payables equal the dashboard and the GL control accounts", async () => {
    const glAr = await gl("1040", "debit");
    const glAp = await gl("2010", "credit");
    expect(glAr).toBeCloseTo(945, 2);
    expect(glAp).toBeCloseTo(945, 2);

    const stats = await t.as.get(`${base()}/dashboard/stats`);
    expect(stats.status, stats.text).toBe(200);
    expect(stats.body.outstanding).toBeCloseTo(glAr, 2);
    expect(stats.body.outstandingPayables).toBeCloseTo(glAp, 2);

    const { computeExecutiveSummary } =
      await import("../../server/services/report-render/statements");
    const to = daysAgo(0);
    const s = await computeExecutiveSummary(t.company.id, { from: daysAgo(60), to });
    expect(s.receivables).toBeCloseTo(stats.body.outstanding, 2);
    expect(s.payables).toBeCloseTo(stats.body.outstandingPayables, 2);
    expect(s.receivables).toBeCloseTo(glAr, 2);
    expect(s.payables).toBeCloseTo(glAp, 2);
    // Overdue figures stay document-based (gross of unapplied credits).
    expect(s.overdueReceivables).toBeCloseTo(1050, 2);
    expect(s.overduePayables).toBeCloseTo(1050, 2);
  });
});
