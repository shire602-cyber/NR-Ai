/**
 * T-722: the public API payment Idempotency-Key survives a void. A same-day reversal deletes the
 * receipt row (and the key kept in its notes); a retry with the same key must not post a second
 * payment. The claim row in usage_counters (no schema change) answers it with a 409.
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

describe("T-722 payment idempotency key survives a void", () => {
  it("a retry after a same-day void is refused and posts no second payment", async () => {
    const t = await h.createTenant();
    const { apiKey, invoiceId, bankId } = await setup(t);
    const url = `/api/v1/invoices/${invoiceId}/payments`;
    const body = { amount: "100.00", date: dubaiToday(), paymentAccountId: bankId };
    const opts = withKey(apiKey, { "Idempotency-Key": "void-same-day-01" });
    const first = await h.anon.post(url, body, opts);
    expect(first.status, first.text).toBe(201);

    const { reverseInvoicePayment } = await import("../../server/services/invoice-payment.service");
    const reversed = await reverseInvoicePayment({
      companyId: t.company.id,
      paymentId: first.body.payment.id,
      actorId: t.user.id,
      reason: "Entered in error",
      date: dubaiToday(),
    });
    expect(reversed.reversed).toBe(true);
    expect(await paymentCount(invoiceId)).toBe(0); // same-day: the receipt row is gone

    const retry = await h.anon.post(url, body, opts);
    expect(retry.status, retry.text).toBe(409);
    expect(retry.body.code).toBe("IDEMPOTENCY_KEY_VOIDED");
    expect(await paymentCount(invoiceId)).toBe(0);

    // A fresh key records the payment again.
    const fresh = await h.anon.post(
      url,
      body,
      withKey(apiKey, { "Idempotency-Key": "void-same-day-02" })
    );
    expect(fresh.status, fresh.text).toBe(201);
    expect(await paymentCount(invoiceId)).toBe(1);
  });

  it("a retry after a payment-account repair is refused and does not double-pay", async () => {
    const t = await h.createTenant();
    const { apiKey, invoiceId, bankId } = await setup(t);
    const url = `/api/v1/invoices/${invoiceId}/payments`;
    const body = { amount: "100.00", date: dubaiToday(), paymentAccountId: bankId };
    const opts = withKey(apiKey, { "Idempotency-Key": "repair-key-0001" });
    const first = await h.anon.post(url, body, opts);
    expect(first.status, first.text).toBe(201);

    const bank = await t.as.post(`/api/companies/${t.company.id}/bank-accounts`, {
      nameEn: "Emirates NBD",
      bankName: "Emirates NBD",
    });
    expect(bank.status, bank.text).toBe(201);
    const { findMispostedPayments, repairMispostedPayments } =
      await import("../../server/services/payment-account-repair.service");
    const found = await findMispostedPayments(t.company.id);
    expect(found).toHaveLength(1);
    const outcomes = await repairMispostedPayments(found, { actorId: t.user.id });
    expect(outcomes).toEqual([expect.objectContaining({ status: "repaired" })]);
    const net = async () =>
      Number(
        (
          await h.sql(
            `SELECT coalesce(sum(amount), 0) AS s FROM invoice_payments WHERE invoice_id = $1`,
            [invoiceId]
          )
        )[0].s
      );
    expect(await net()).toBe(100);

    const retry = await h.anon.post(url, body, opts);
    expect(retry.status, retry.text).toBe(409);
    expect(retry.body.code).toBe("IDEMPOTENCY_KEY_VOIDED");
    expect(await net()).toBe(100);
  });

  it("the claim is per invoice: the same key on another invoice is a new request", async () => {
    const t = await h.createTenant();
    const a = await setup(t);
    const b = await setup(t);
    const body = (bankId: string) => ({
      amount: "10.00",
      date: dubaiToday(),
      paymentAccountId: bankId,
    });
    const opts = withKey(a.apiKey, { "Idempotency-Key": "shared-key-0001" });
    expect(
      (await h.anon.post(`/api/v1/invoices/${a.invoiceId}/payments`, body(a.bankId), opts)).status
    ).toBe(201);
    const other = await h.anon.post(
      `/api/v1/invoices/${b.invoiceId}/payments`,
      body(b.bankId),
      opts
    );
    expect(other.status, other.text).toBe(201);
    expect(await paymentCount(b.invoiceId)).toBe(1);
  });
});
