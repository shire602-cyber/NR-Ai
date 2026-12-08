/**
 * T-622: POST /bills/backfill-gl re-posts payments that have no journal entry. It must only
 * consider active payments: a voided legacy payment (status 'voided', its journal gone) must not
 * be re-posted, while an active one with no journal still is.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));

async function paidBill(t: Tenant, number: string) {
  const bank = await accountByCode(t, "1020");
  const b = await t.as.post(`/api/companies/${t.company.id}/bills`, {
    vendor_name: "Backfill Vendor LLC",
    bill_number: number,
    bill_date: daysAgo(60),
    due_date: daysAgo(30),
    line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 0 }],
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  const p = await t.as.post(`/api/bills/${b.body.id}/payments`, {
    payment_date: daysAgo(40),
    amount: 1000,
    payment_account_id: bank.id,
  });
  expect(p.status, p.text).toBeLessThan(300);
  const [row] = await h.sql<{ id: string }>(
    `SELECT id FROM bill_payments WHERE bill_id = $1 AND kind = 'payment'`,
    [b.body.id]
  );
  return { billId: b.body.id as string, paymentId: row.id };
}

/** Simulate a legacy payment row that never had a journal entry. */
async function dropJournals(companyId: string, paymentId: string) {
  await h.sql(
    `DELETE FROM journal_lines WHERE entry_id IN
       (SELECT id FROM journal_entries WHERE company_id = $1 AND source_id = $2)`,
    [companyId, paymentId]
  );
  await h.sql(`DELETE FROM journal_entries WHERE company_id = $1 AND source_id = $2`, [
    companyId,
    paymentId,
  ]);
}

const jeCount = async (companyId: string, paymentId: string) =>
  Number(
    (
      await h.sql<{ n: string }>(
        `SELECT COUNT(*)::int AS n FROM journal_entries WHERE company_id = $1 AND source_id = $2`,
        [companyId, paymentId]
      )
    )[0].n
  );

describe("T-622 bill backfill-gl only re-posts active payments", () => {
  it("skips a voided payment without a journal, still posts an active one", async () => {
    const t = await h.createTenant();
    const voided = await paidBill(t, "T622-VOID");
    const active = await paidBill(t, "T622-ACTIVE");

    await h.sql(`UPDATE bill_payments SET status = 'voided' WHERE id = $1`, [voided.paymentId]);
    await dropJournals(t.company.id, voided.paymentId);
    await dropJournals(t.company.id, active.paymentId);
    expect(await jeCount(t.company.id, voided.paymentId)).toBe(0);
    expect(await jeCount(t.company.id, active.paymentId)).toBe(0);

    const r = await t.as.post(`/api/companies/${t.company.id}/bills/backfill-gl`, {});
    expect(r.status, r.text).toBe(200);

    expect(await jeCount(t.company.id, voided.paymentId)).toBe(0);
    expect(await jeCount(t.company.id, active.paymentId)).toBe(1);
    expect(r.body.paymentsPosted).toBe(1);
  });
});
