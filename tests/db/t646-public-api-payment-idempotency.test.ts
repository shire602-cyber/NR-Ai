/**
 * T-646: POST /api/v1/invoices/:id/payments honours an Idempotency-Key. A retry after a timeout
 * replays the stored receipt instead of recording a second payment.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

const withKey = (key: string, extra: Record<string, string> = {}) => ({
  token: null,
  headers: { Authorization: `ApiKey ${key}`, ...extra },
});

async function setup(t: Tenant) {
  const created = await t.as.post(`/api/companies/${t.company.id}/api-keys`, {
    name: "Idem",
    scopes: ["read:invoices", "write:payments"],
  });
  expect(created.status, created.text).toBe(201);
  const c = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Idem Customer",
    date: dubaiToday(),
    lines: [{ description: "Service", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(c.status, c.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  const bank = await accountByCode(t, "1020");
  return { apiKey: created.body.key as string, invoiceId: c.body.id as string, bankId: bank.id };
}

const paymentCount = async (invoiceId: string) =>
  (
    await h.sql(`SELECT count(*)::int AS n FROM invoice_payments WHERE invoice_id = $1`, [
      invoiceId,
    ])
  )[0].n as number;

describe("T-646 public API payment idempotency", () => {
  it("replays the stored receipt for the same key; a different key records a second payment", async () => {
    const t = await h.createTenant();
    const { apiKey, invoiceId, bankId } = await setup(t);
    const url = `/api/v1/invoices/${invoiceId}/payments`;
    const body = { amount: "100.00", date: dubaiToday(), paymentAccountId: bankId };

    const first = await h.anon.post(
      url,
      body,
      withKey(apiKey, { "Idempotency-Key": "retry-key-0001" })
    );
    expect(first.status, first.text).toBe(201);
    const second = await h.anon.post(
      url,
      body,
      withKey(apiKey, { "Idempotency-Key": "retry-key-0001" })
    );
    expect(second.status, second.text).toBe(201);
    expect(second.body).toEqual(first.body);
    expect(await paymentCount(invoiceId)).toBe(1);
    const journals = await h.sql(
      `SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1 AND source = 'payment'`,
      [t.company.id]
    );
    expect(journals[0].n).toBe(1);

    const other = await h.anon.post(
      url,
      body,
      withKey(apiKey, { "Idempotency-Key": "retry-key-0002" })
    );
    expect(other.status, other.text).toBe(201);
    expect(other.body.payment.id).not.toBe(first.body.payment.id);
    expect(await paymentCount(invoiceId)).toBe(2);

    // No header: unchanged behaviour (a third payment).
    const none = await h.anon.post(url, body, withKey(apiKey));
    expect(none.status, none.text).toBe(201);
    expect(await paymentCount(invoiceId)).toBe(3);
  });

  it("two concurrent requests with one key record one payment", async () => {
    const t = await h.createTenant();
    const { apiKey, invoiceId, bankId } = await setup(t);
    const url = `/api/v1/invoices/${invoiceId}/payments`;
    const body = { amount: "50.00", date: dubaiToday(), paymentAccountId: bankId };
    const opts = withKey(apiKey, { "Idempotency-Key": "race-key-00001" });
    const [a, b] = await Promise.all([h.anon.post(url, body, opts), h.anon.post(url, body, opts)]);
    expect([a.status, b.status]).toEqual([201, 201]);
    expect(a.body.payment.id).toBe(b.body.payment.id);
    expect(await paymentCount(invoiceId)).toBe(1);
  });

  it("rejects a key reused with a different amount and a malformed key", async () => {
    const t = await h.createTenant();
    const { apiKey, invoiceId, bankId } = await setup(t);
    const url = `/api/v1/invoices/${invoiceId}/payments`;
    const date = dubaiToday();
    const opts = withKey(apiKey, { "Idempotency-Key": "reuse-key-0001" });
    expect(
      (await h.anon.post(url, { amount: "10.00", date, paymentAccountId: bankId }, opts)).status
    ).toBe(201);
    const reused = await h.anon.post(
      url,
      { amount: "20.00", date, paymentAccountId: bankId },
      opts
    );
    expect(reused.status).toBe(409);
    expect(reused.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
    const bad = await h.anon.post(
      url,
      { amount: "10.00", date, paymentAccountId: bankId },
      withKey(apiKey, { "Idempotency-Key": "x" })
    );
    expect(bad.status).toBe(400);
    expect(bad.body.code).toBe("INVALID_IDEMPOTENCY_KEY");
    expect(await paymentCount(invoiceId)).toBe(1);
  });

  it("another company's invoice stays a 404 even with a key", async () => {
    const a = await h.createTenant();
    const b = await h.createSecondTenant();
    const mine = await setup(a);
    const theirs = await setup(b);
    const r = await h.anon.post(
      `/api/v1/invoices/${theirs.invoiceId}/payments`,
      { amount: "10.00", date: dubaiToday(), paymentAccountId: theirs.bankId },
      withKey(mine.apiKey, { "Idempotency-Key": "tenant-key-0001" })
    );
    expect(r.status).toBe(404);
    expect(await paymentCount(theirs.invoiceId)).toBe(0);
  });
});
