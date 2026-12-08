/**
 * T-628: a bank line left 'processing' by a run that crashed after claiming it. Retrying the match
 * recovers it: no payment posted -> the line is reset and matched normally; payments posted -> the
 * line is flagged for review and no second payment is posted; a fresh claim is left alone.
 * The crash is simulated by writing the claim state directly (and, for the posted case, by posting
 * the payment exactly as the crashed run would have).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { provide, resolve } from "../../server/platform/service-registry";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const DESC = "STUCK LINE";

async function setup(name: string, invoiceUnitPrice = 1000) {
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
    lines: [{ description: "Consulting", quantity: 1, unitPrice: invoiceUnitPrice, vatRate: 5 }],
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
  it("claimed before the column existed (NULL): first retry stamps the lease, a later one recovers", async () => {
    const { t, lineId, invoiceId } = await setup("T628N");
    await strand(lineId, null);
    const first = await match(t, lineId, invoiceId);
    expect(first.status, first.text).toBe(409);
    expect(first.body.code).toBe("ALREADY_RECONCILED");
    const stamped = await line(lineId);
    expect(stamped.matched_type).toBe("processing");
    expect(stamped.processing_since).not.toBeNull();
    expect(await payments(invoiceId)).toHaveLength(0);
    await strand(lineId, 30);
    const r = await match(t, lineId, invoiceId);
    expect(r.status, r.text).toBe(201);
    expect(await payments(invoiceId)).toHaveLength(1);
  });

  it("stale claim with no posted payment is reset and matches", async () => {
    const { t, lineId, invoiceId } = await setup("T628A");
    await strand(lineId, 30);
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

describe("T-628 fencing and bills", () => {
  it("a stale run that resumes after another run reclaimed and completed is compensated", async () => {
    // The invoice has room for two payments, so run A's late payment succeeds and only the
    // completion fence stops it.
    const { t, lineId, invoiceId } = await setup("T628F", 2000);
    const real =
      resolve<(a: Record<string, unknown>) => Promise<unknown>>("invoices.recordPayment");
    let calls = 0;
    let aResult: unknown;
    let aReachedPayment!: () => void;
    const aWaiting = new Promise<void>((r) => (aReachedPayment = r));
    let releaseA!: () => void;
    const gate = new Promise<void>((r) => (releaseA = r));
    provide(
      "invoices.recordPayment",
      async (args: Record<string, unknown>) => {
        if (++calls === 1) {
          aReachedPayment();
          await gate; // run A stalls here, after claiming the line
          aResult = await real(args);
          return aResult;
        }
        return real(args);
      },
      { replace: true }
    );
    try {
      const a = match(t, lineId, invoiceId);
      await aWaiting;
      await strand(lineId, 30); // A's lease is now stale
      const b = await match(t, lineId, invoiceId);
      expect(b.status, b.text).toBe(201);
      releaseA();
      const aRes = await a;
      expect(aRes.status, aRes.text).toBe(409);
      const matches = await h.sql<{ id: string }>(
        `SELECT id FROM bank_transaction_matches WHERE bank_transaction_id = $1 AND status = 'active'`,
        [lineId]
      );
      expect(matches).toHaveLength(1);
      // T-729: A's payment journal entry is reversed by the compensation, not merely uncounted.
      const aEntryId = (aResult as { journalEntryId?: string | null }).journalEntryId;
      expect(aEntryId).toBeTruthy();
      const [aEntry] = await h.sql<{ reversed_by_entry_id: string | null; reversal_kind: string }>(
        `SELECT reversed_by_entry_id, reversal_kind FROM journal_entries WHERE id = $1`,
        [aEntryId]
      );
      expect(aEntry.reversed_by_entry_id).not.toBeNull();
      const [rev] = await h.sql<{ entry_kind: string; reversed_entry_id: string }>(
        `SELECT entry_kind, reversed_entry_id FROM journal_entries WHERE id = $1`,
        [aEntry.reversed_by_entry_id]
      );
      expect(rev.entry_kind).toBe("reversal");
      expect(rev.reversed_entry_id).toBe(aEntryId);
      const live = await h.sql<{ n: string }>(
        `SELECT COUNT(*)::text AS n FROM invoice_payments
          WHERE invoice_id = $1 AND method = 'bank_reconciliation'`,
        [invoiceId]
      );
      expect(Number(live[0].n)).toBe(1);
      const after = await line(lineId);
      expect(after.is_reconciled).toBe(true);
      expect(after.matched_type).toBe("invoice");
    } finally {
      provide("invoices.recordPayment", real, { replace: true });
    }
  });

  it("a stale line with a posted bill payment is flagged and posts nothing more", async () => {
    const t = await h.createTenant({ name: "T628Bill" });
    const acct = await t.as.post(`${base(t)}/bank-accounts`, {
      nameEn: "Main current",
      bankName: "Emirates NBD",
      currency: "AED",
    });
    expect(acct.status, acct.text).toBe(201);
    const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
      bankAccountId: acct.body.id,
      csvContent: ["Date,Description,Debit,Credit", `2026-10-18,${DESC},1050.00,`].join("\n"),
      acknowledgeAmbiguity: true,
    });
    expect(imp.status, imp.text).toBe(201);
    const [ln] = await h.sql<{ id: string }>(
      `SELECT id FROM bank_transactions WHERE company_id = $1`,
      [t.company.id]
    );
    const created = await t.as.post(`${base(t)}/bills`, {
      vendor_name: "Stuck Vendor LLC",
      vendor_trn: "100000000000003",
      bill_number: `B-${randomUUID().slice(0, 6)}`,
      bill_date: "2026-10-01",
      due_date: "2026-10-31",
      line_items: [{ description: "Service", quantity: 1, unit_price: 1000, vat_rate: 5 }],
    });
    expect(created.status, created.text).toBe(200);
    const billId = created.body.id as string;
    const appr = await t.as.post(`/api/bills/${billId}/approve`, {});
    expect(appr.status, appr.text).toBe(200);

    await strand(ln.id, 0);
    const record = resolve<(a: Record<string, unknown>) => Promise<unknown>>("bills.recordPayment");
    await record({
      billId,
      companyId: t.company.id,
      amount: "1050.00",
      amountFils: 105000,
      date: "2026-10-18",
      paymentAccountId: acct.body.glAccountId,
      reference: null,
      notes: `Reconciled from bank statement: ${DESC}`,
      method: "bank_reconciliation",
      userId: t.user.id,
      actorId: t.user.id,
    });
    await strand(ln.id, 30);

    const r = await t.as.post(`${base(t)}/bank-statements/${ln.id}/match`, {
      matchedType: "bill",
      matchedId: billId,
    });
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("BANK_LINE_RECOVERY_REVIEW");
    const pays = await h.sql<{ id: string }>(
      `SELECT id FROM bill_payments WHERE bill_id = $1 AND kind = 'payment'`,
      [billId]
    );
    expect(pays).toHaveLength(1);
    expect((await line(ln.id)).matched_type).toBe("processing_review");
  });
});
