/**
 * T-623: POST /invoices/:id/payments must refuse a future payment date (like write-off and
 * receive-payments), and must not create a payment row or journal for it.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();

describe("T-623 invoice payment refuses a future date", () => {
  it("rejects a future paymentDate with 422 and writes nothing; accepts today", async () => {
    const t = await h.createTenant();
    const cid = t.company.id;
    const bank = await accountByCode(t, "1020");
    const c = await t.as.post(`/api/companies/${cid}/invoices`, {
      customerName: "Acme LLC",
      placeOfSupplyEmirate: "dubai",
      date: dubaiIso(new Date(Date.now() - 10 * 86_400_000)),
      lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(c.status, c.text).toBe(200);
    const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
    expect(s.status, s.text).toBe(200);
    const url = `/api/companies/${cid}/invoices/${c.body.id}/payments`;

    const future = dubaiIso(new Date(Date.now() + 30 * 86_400_000));
    const bad = await t.as.post(url, { amount: 500, date: future, paymentAccountId: bank.id });
    expect(bad.status, bad.text).toBe(422);

    const [pay] = await h.sql<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM invoice_payments WHERE invoice_id = $1`,
      [c.body.id]
    );
    expect(Number(pay.n)).toBe(0);
    const [je] = await h.sql<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM journal_entries WHERE company_id = $1 AND source = 'invoice_payment'`,
      [cid]
    );
    expect(Number(je.n)).toBe(0);

    const ok = await t.as.post(url, {
      amount: 500,
      date: dubaiIso(new Date()),
      paymentAccountId: bank.id,
    });
    expect(ok.status, ok.text).toBe(201);
  });
});
