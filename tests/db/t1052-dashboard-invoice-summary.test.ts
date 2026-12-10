/**
 * T-1052: the dashboard summary endpoints replace `invoices?all=true` and `journal` on the
 * dashboard. The recent rows and counts must equal what the client used to compute from the full
 * list (old receivableCounts rules, Needs-you overdue count, drafts, first four rows), for a
 * company with voids, credit notes, part payments, foreign currency and a second company.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";
import { uaeToday } from "../../shared/uae-date";
import { overdueDaysFor } from "../../client/src/lib/invoice-overdue";
import { countOverdueInvoices } from "../../client/src/pages/dashboard/needsYou";

const h = useHarness();
const DAY = 86_400_000;
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * DAY));
const daysAhead = (n: number) => dubaiIso(new Date(Date.now() + n * DAY));
const RATE = 3.6725;

let a: Tenant;
let b: Tenant;
let boundaryDue = "";

/** The old client rule (receivableCounts, removed with T-1052), applied to the full list. */
function oldCounts(list: any[], asOf: string) {
  let open = 0;
  let overdue = 0;
  for (const invoice of list) {
    if (!["sent", "partial"].includes(String(invoice.status))) continue;
    if (invoice.invoiceType === "credit_note") continue;
    if (typeof invoice.openBalance === "number" && !(invoice.openBalance > 0)) continue;
    open += 1;
    if (invoice.dueDate && overdueDaysFor(invoice.dueDate, asOf) > 0) overdue += 1;
  }
  return { open, overdue };
}

async function issue(
  t: Tenant,
  contactId: string,
  over: Record<string, unknown> = {},
  price = 1000
) {
  const c = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Acme LLC",
    contactId,
    date: daysAgo(20),
    dueDate: daysAgo(5),
    lines: [{ description: "Consulting", quantity: 1, unitPrice: price, vatRate: 5 }],
    ...over,
  });
  expect(c.status, c.text).toBe(200);
  return c.body.id as string;
}
async function send(t: Tenant, id: string) {
  const s = await t.as.patch(`/api/invoices/${id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
}
async function pay(t: Tenant, id: string, amount: number) {
  const bank = await accountByCode(t, "1020");
  const p = await t.as.post(`/api/companies/${t.company.id}/invoices/${id}/payments`, {
    date: daysAgo(10),
    method: "bank",
    paymentAccountId: bank.id,
    amount,
  });
  expect(p.status, p.text).toBe(201);
}

beforeAll(async () => {
  a = await h.createTenant();
  b = await h.createSecondTenant();
  const co = a.company.id;
  const rate = await a.as.post(`/api/companies/${co}/exchange-rates`, {
    fromCurrency: "USD",
    rate: RATE,
    effectiveDate: daysAgo(40),
  });
  expect(rate.status, rate.text).toBeLessThan(300);
  const contact = await a.as.post(`/api/companies/${co}/customer-contacts`, { name: "Acme LLC" });
  const cid = contact.body.id as string;

  const overdueUnpaid = await issue(a, cid);
  await send(a, overdueUnpaid);
  const part = await issue(a, cid);
  await send(a, part);
  await pay(a, part, 400);
  const future = await issue(a, cid, { dueDate: daysAhead(10) });
  await send(a, future);
  const usd = await issue(a, cid, { currency: "USD", exchangeRate: RATE }, 100);
  await send(a, usd);
  await pay(a, usd, 40);
  const settled = await issue(a, cid);
  await send(a, settled);
  await pay(a, settled, 1050);
  const credited = await issue(a, cid);
  await send(a, credited);
  const cn = await a.as.post(`/api/companies/${co}/invoices/${credited}/credit-note`, {});
  expect(cn.status, cn.text).toBe(201);
  const voided = await issue(a, cid);
  await send(a, voided);
  const v = await a.as.patch(`/api/invoices/${voided}/status`, { status: "void" });
  expect(v.status, v.text).toBeLessThan(300);
  await issue(a, cid); // draft
  await issue(a, cid); // draft
  // Dubai day boundary: due 20:00Z on the day before today is still "today" in Dubai (not overdue).
  // The API keeps only the day, so the instant is written straight to the column.
  const boundary = await issue(a, cid);
  await send(a, boundary);
  boundaryDue = `${daysAgo(1)}T20:00:00.000Z`;
  await h.sql(`UPDATE invoices SET due_date = $1 WHERE id = $2`, [boundaryDue, boundary]);
  // Date ties: two invoices share a date so only the tiebreak orders them.
  const tieDate = daysAgo(1);
  await issue(a, cid, { date: tieDate });
  await issue(a, cid, { date: tieDate });

  // A second company with its own sent, overdue invoice: must never leak into A's summary.
  const bc = await b.as.post(`/api/companies/${b.company.id}/customer-contacts`, {
    name: "B Cust",
  });
  await send(b, await issue(b, bc.body.id as string));
});

describe("T-1052 dashboard summary equals the old full-list computation", () => {
  it("rows and counts match, scoped to the company", async () => {
    const co = a.company.id;
    const full = await a.as.get(`/api/companies/${co}/invoices?all=true`);
    expect(full.status, full.text).toBe(200);
    const list = full.body as any[];
    const today = uaeToday();

    const res = await a.as.get(`/api/companies/${co}/invoices/dashboard-summary`);
    expect(res.status, res.text).toBe(200);
    const s = res.body;

    expect(s.totalCount).toBe(list.length);
    expect(s.draftCount).toBe(list.filter((i) => i.status === "draft").length);
    expect({ open: s.openCount, overdue: s.overdueCount }).toEqual(oldCounts(list, today));
    expect(s.needsYouOverdueCount).toBe(countOverdueInvoices(list, today));
    // Sanity: the scenario really exercises every branch.
    expect(s.openCount).toBeGreaterThan(2);
    expect(s.overdueCount).toBeGreaterThan(0);
    expect(s.draftCount).toBe(4);

    // The boundary invoice (due 20:00Z yesterday = Dubai today) is stored with its time, is not
    // overdue by the Dubai day, but a plain UTC-day rule would count it: pin the difference.
    const stored = list.find((i) => String(i.dueDate).startsWith(boundaryDue.slice(0, 10)));
    expect(new Date(stored.dueDate).toISOString()).toBe(boundaryDue);
    const utcOverdue = list.filter(
      (i) =>
        ["sent", "partial"].includes(i.status) &&
        i.invoiceType !== "credit_note" &&
        i.openBalance > 0 &&
        i.dueDate &&
        new Date(i.dueDate).toISOString().slice(0, 10) < today
    ).length;
    expect(utcOverdue).toBe(s.overdueCount + 1);

    expect(s.recent).toHaveLength(4);
    // The first four of the old list, in the same order (ties broken by created_at, id).
    expect(s.recent.map((r: any) => r.id)).toEqual(list.slice(0, 4).map((i) => i.id));
    for (const row of s.recent) expect(row).toEqual(list.find((i) => i.id === row.id));
    // Same order as the list: the dates never rise down the rows.
    const stamps = s.recent.map((r: any) => new Date(r.date).getTime());
    expect([...stamps].sort((x, y) => y - x)).toEqual(stamps);
  });

  it("another company's data never changes the figures", async () => {
    const res = await b.as.get(`/api/companies/${b.company.id}/invoices/dashboard-summary`);
    expect(res.status, res.text).toBe(200);
    expect(res.body.totalCount).toBe(1);
    expect(res.body.openCount).toBe(1);
    expect(res.body.recent).toHaveLength(1);
    const cross = await b.as.get(`/api/companies/${a.company.id}/invoices/dashboard-summary`);
    expect(cross.status).toBe(404);
    const crossJournal = await b.as.get(`/api/companies/${a.company.id}/journal/has-entries`);
    expect(crossJournal.status).toBe(404);
  });

  it("has-entries matches the journal list", async () => {
    const list = await a.as.get(`/api/companies/${a.company.id}/journal`);
    const res = await a.as.get(`/api/companies/${a.company.id}/journal/has-entries`);
    expect(res.status, res.text).toBe(200);
    expect(res.body.hasEntries).toBe(list.body.length > 0);
    expect(res.body.hasEntries).toBe(true);
    const empty = await h.createTenant();
    const none = await empty.as.get(`/api/companies/${empty.company.id}/journal/has-entries`);
    const noneList = await empty.as.get(`/api/companies/${empty.company.id}/journal`);
    expect(none.body.hasEntries).toBe(noneList.body.length > 0);
  });
});
