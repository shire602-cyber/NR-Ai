/**
 * T-628: a bank line left 'processing' by a run that crashed after claiming it. Retrying the match
 * recovers it: no payment posted -> the line is reset and matched normally; payments posted -> the
 * line is flagged for review and no second payment is posted; a fresh claim is left alone.
 * The crash is simulated by writing the claim state directly (and, for the posted case, by posting
 * the payment exactly as the crashed run would have).
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { resolve } from "../../server/platform/service-registry";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const DESC = "STUCK LINE";

async function setup(name: string) {
  const t = await h.createTenant({ name });
  const acct = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "Main current",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(acct.status, acct.text).toBe(201);
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: acct.body.id,
    csvContent: ["Date,Description,Debit,Credit", `2026-10-18,${DESC},,1050.00`].join("\n"),
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const [line] = await h.sql<{ id: string }>(
    `SELECT id FROM bank_transactions WHERE company_id = $1`,
    [t.company.id]
  );
  const c = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Stuck Customer LLC",
    date: "2026-10-01",
    dueDate: "2026-10-31",
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(c.status, c.text).toBe(200);
  const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
  expect(s.status, s.text).toBe(200);
  return {
    t,
    lineId: line.id,
    invoiceId: c.body.id as string,
    glAccountId: acct.body.glAccountId as string,
  };
}

/** What a crashed run leaves: the claim, with the lease `ageMinutes` old (null = pre-0174). */
async function strand(lineId: string, ageMinutes: number | null) {
  await h.sql(
    `UPDATE bank_transactions SET match_status = 'suggested', matched_type = 'processing',
            processing_since = ${ageMinutes === null ? "NULL" : `now() - make_interval(mins => ${ageMinutes})`}
      WHERE id = $1`,
    [lineId]
  );
}

const line = async (id: string) =>
  (
    await h.sql<{
      matched_type: string | null;
      match_status: string;
      is_reconciled: boolean;
      processing_since: string | null;
    }>(
      `SELECT matched_type, match_status, is_reconciled, processing_since FROM bank_transactions WHERE id = $1`,
      [id]
    )
  )[0];

const payments = async (invoiceId: string) =>
  h.sql<{ id: string }>(`SELECT id FROM invoice_payments WHERE invoice_id = $1`, [invoiceId]);

const match = (t: Tenant, lineId: string, invoiceId: string) =>
  t.as.post(`${base(t)}/bank-statements/${lineId}/match`, {
    matchedType: "invoice",
    matchedId: invoiceId,
  });

describe("T-628 stale processing bank line", () => {
  it.each([
    ["30 minutes old", 30],
    ["claimed before the column existed (NULL)", null],
  ])("stale claim (%s) with no posted payment is reset and matches", async (_label, age) => {
    const { t, lineId, invoiceId } = await setup(`T628A${age}`);
    await strand(lineId, age);
    const r = await match(t, lineId, invoiceId);
    expect(r.status, r.text).toBe(201);
    const after = await line(lineId);
    expect(after.is_reconciled).toBe(true);
    expect(after.matched_type).toBe("invoice");
    expect(after.processing_since).toBeNull();
    expect(await payments(invoiceId)).toHaveLength(1);
  });

  it("stale claim whose payment was posted is flagged and posts no second payment", async () => {
    const { t, lineId, invoiceId, glAccountId } = await setup("T628B");
    // The crashed run's payment, exactly as recordInvoicePaymentFor wrote it.
    const record =
      resolve<(a: Record<string, unknown>) => Promise<unknown>>("invoices.recordPayment");
    await strand(lineId, 0);
    await record({
      invoiceId,
      companyId: t.company.id,
      amount: 1050,
      date: new Date("2026-10-18T00:00:00.000Z"),
      method: "bank_reconciliation",
      reference: null,
      notes: `Reconciled from bank statement: ${DESC}`,
      paymentAccountId: glAccountId,
      paymentExchangeRate: null,
      createdBy: t.user.id,
    });
    await strand(lineId, 30);
    expect(await payments(invoiceId)).toHaveLength(1);

    const r = await match(t, lineId, invoiceId);
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("BANK_LINE_RECOVERY_REVIEW");
    expect(await payments(invoiceId)).toHaveLength(1);
    const flagged = await line(lineId);
    expect(flagged.is_reconciled).toBe(false);
    expect(flagged.matched_type).toBe("processing_review");

    // Retrying stays refused (no second payment), until a person unmatches the line.
    const again = await match(t, lineId, invoiceId);
    expect(again.status, again.text).toBe(409);
    expect(again.body.code).toBe("BANK_LINE_RECOVERY_REVIEW");
    expect(await payments(invoiceId)).toHaveLength(1);
  });

  it("a fresh processing claim is left alone", async () => {
    const { t, lineId, invoiceId } = await setup("T628C");
    await strand(lineId, 1);
    const r = await match(t, lineId, invoiceId);
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("ALREADY_RECONCILED");
    const after = await line(lineId);
    expect(after.matched_type).toBe("processing");
    expect(after.processing_since).not.toBeNull();
    expect(await payments(invoiceId)).toHaveLength(0);
  });
});
