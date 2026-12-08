/**
 * T-757: the payment-account repair carries the public API Idempotency-Key onto the moved receipt,
 * so a retry replays it (no double move, no 409), and puts the reason in the journal memo.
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

const rows = async (invoiceId: string) =>
  h.sql(
    `SELECT id, amount::text AS amount, notes, payment_account_id, journal_entry_id
       FROM invoice_payments WHERE invoice_id = $1 ORDER BY created_at`,
    [invoiceId]
  );

describe("T-757 payment-account repair keeps the idempotency key", () => {
  it("a retry after the repair replays the moved receipt; other keys or bodies keep the 409", async () => {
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
    expect(found[0].idempotencyKey).toBe("repair-key-0001");
    const outcomes = await repairMispostedPayments(found, { actorId: t.user.id });
    expect(outcomes).toEqual([expect.objectContaining({ status: "repaired" })]);

    const live = await rows(invoiceId);
    expect(live).toHaveLength(1);
    expect(live[0].notes).toBe("idempotency-key:repair-key-0001");
    expect(live[0].payment_account_id).not.toBe(bankId);
    const memo = await h.sql(`SELECT memo FROM journal_entries WHERE id = $1`, [
      live[0].journal_entry_id,
    ]);
    expect(memo[0].memo).toContain("Reclass: payment posted to 1020 moved to the bank account");

    // Same key, same body (naming the old account): replays the moved receipt, no second move.
    const retry = await h.anon.post(url, body, opts);
    expect(retry.status, retry.text).toBe(201);
    expect(retry.body.payment.id).toBe(live[0].id);
    expect(await rows(invoiceId)).toHaveLength(1);

    // A repeat repair finds nothing left to move.
    expect(await findMispostedPayments(t.company.id)).toHaveLength(0);

    // Same key, different amount: the existing 409.
    const other = await h.anon.post(url, { ...body, amount: "50.00" }, opts);
    expect(other.status, other.text).toBe(409);
    expect(other.body.code).toBe("IDEMPOTENCY_KEY_REUSED");

    // Same key, an account that is not a repaired one: the existing 409.
    const wrongAcct = await accountByCode(t, "1010");
    const diffAcct = await h.anon.post(url, { ...body, paymentAccountId: wrongAcct.id }, opts);
    expect(diffAcct.status, diffAcct.text).toBe(409);
    expect(diffAcct.body.code).toBe("IDEMPOTENCY_KEY_REUSED");
    expect(await rows(invoiceId)).toHaveLength(1);

    // A different key is a new request, not a replay of the moved receipt.
    const fresh = await h.anon.post(
      url,
      { ...body, amount: "10.00" },
      withKey(apiKey, { "Idempotency-Key": "repair-key-0002" })
    );
    expect(fresh.status, fresh.text).toBe(201);
    expect(fresh.body.payment.id).not.toBe(live[0].id);
    expect(await rows(invoiceId)).toHaveLength(2);
  });
});
