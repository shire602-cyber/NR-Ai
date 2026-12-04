process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || "6";

/**
 * T-440: a bank match records its payments in one transaction and inserts the match rows in a
 * later one. The later transaction now locks the bank line, the bills/invoices and the payment
 * rows, and refuses (409 PAYMENT_NOT_ACTIVE) unless every payment is still live, so a void that
 * committed in the gap can no longer leave an active match on a voided payment. The failure runs
 * the existing compensation (reverses the payments just recorded) and leaves the line matchable.
 *
 * The gap is opened by wrapping the "bills.recordPayment" / "invoices.recordPayment" service so
 * the payment is voided right after it is recorded. The race cases need real Postgres.
 */
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { ledgerTotals, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

type Fn = (...args: never[]) => unknown;
const restores: Array<() => void> = [];
afterEach(() => {
  while (restores.length) restores.pop()!();
});

/** Replace a registry service with a wrapper around the original; restored after the test. */
async function wrapService(name: string, wrap: (original: Fn) => Fn) {
  const registry = await import("../../server/platform/service-registry");
  const original = registry.resolve<Fn>(name);
  registry.provide(name, wrap(original), { replace: true });
  const restore = () => registry.provide(name, original, { replace: true });
  restores.push(restore);
  return restore;
}

async function newBill(t: Tenant, vendor: string) {
  const created = await t.as.post(`${base(t)}/bills`, {
    vendor_name: vendor,
    vendor_trn: "100000000000003",
    bill_number: `B-${randomUUID().slice(0, 6)}`,
    bill_date: "2026-10-01",
    due_date: "2026-10-31",
    line_items: [{ description: "Service", quantity: 1, unit_price: 1000, vat_rate: 5 }],
  });
  expect(created.status, created.text).toBe(200);
  const appr = await t.as.post(`/api/bills/${created.body.id}/approve`, {});
  expect(appr.status, appr.text).toBe(200);
  return created.body.id as string;
}

async function setup() {
  const t = await h.createTenant({ name: "T440" });
  const co = await t.as.patch(base(t), {
    trnVatNumber: "100123456700003",
    vatRegistered: true,
    emirate: "dubai",
  });
  expect(co.status, co.text).toBe(200);
  const acct = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "Main current",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(acct.status, acct.text).toBe(201);
  return { t, bankId: acct.body.id as string, glAccountId: acct.body.glAccountId as string };
}

async function importLine(t: Tenant, bankId: string, description: string, side: "out" | "in") {
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: bankId,
    csvContent: [
      "Date,Description,Debit,Credit",
      side === "out" ? `2026-10-18,${description},1050.00,` : `2026-10-18,${description},,1050.00`,
    ].join("\n"),
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const [txn] = await h.sql<{ id: string }>(
    `SELECT id FROM bank_transactions WHERE company_id = $1 AND description = $2`,
    [t.company.id, description]
  );
  return txn.id;
}

async function actorId(t: Tenant) {
  const [r] = await h.sql<{ user_id: string }>(
    `SELECT user_id FROM company_users WHERE company_id = $1 LIMIT 1`,
    [t.company.id]
  );
  return r.user_id;
}

async function voidBill(t: Tenant, billId: string, paymentId: string) {
  const { voidBillPayment } = await import("../../server/services/bill-payment.service");
  return voidBillPayment({
    billId,
    paymentId,
    companyId: t.company.id,
    actorId: await actorId(t),
    reason: "T-440 void",
  });
}

const paymentIdOf = (r: any): string => r?.payment?.id ?? r?.paymentId ?? r?.id;

async function liveMatches(txnId: string) {
  return h.sql(
    `SELECT id FROM bank_transaction_matches WHERE bank_transaction_id = $1
        AND status IN ('active','pending')`,
    [txnId]
  );
}

async function assertNothingMatched(
  t: Tenant,
  glAccountId: string,
  txnId: string,
  billIds: string[]
) {
  expect(await liveMatches(txnId)).toHaveLength(0);
  const [line] = await h.sql<{ is_reconciled: boolean; matched_type: string | null }>(
    `SELECT is_reconciled, matched_type FROM bank_transactions WHERE id = $1`,
    [txnId]
  );
  expect(line.is_reconciled).toBe(false);
  expect(line.matched_type).toBeNull();
  const bills = await h.sql<{ status: string }>(
    `SELECT status FROM vendor_bills WHERE id = ANY($1)`,
    [billIds]
  );
  expect(bills.map((b) => b.status)).toEqual(billIds.map(() => "approved"));
  const net = await h.sql<{ bill_id: string; paid: string }>(
    `SELECT bill_id, COALESCE(SUM(amount), 0)::text AS paid FROM bill_payments
      WHERE bill_id = ANY($1) GROUP BY bill_id`,
    [billIds]
  );
  for (const row of net) expect(Number(row.paid), row.bill_id).toBe(0);
  const totals = await ledgerTotals(t.company.id);
  expect(totals.debit).toBeCloseTo(totals.credit, 2);
  const [bankGl] = await h.sql<{ net: string }>(
    `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::text AS net
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND jl.account_id = $2`,
    [t.company.id, glAccountId]
  );
  expect(Number(bankGl.net)).toBe(0);
}

describe("T-440 a bank match locks and checks its payments", () => {
  it("refuses a match whose bill payment was voided before the match insert, and compensates", async () => {
    const { t, bankId, glAccountId } = await setup();
    const billId = await newBill(t, "Acme Hosting LLC");
    const txnId = await importLine(t, bankId, "VENDOR SINGLE", "out");
    const restore = await wrapService(
      "bills.recordPayment",
      (original) =>
        (async (...a: never[]) => {
          const r = await original(...a);
          await voidBill(t, billId, paymentIdOf(r));
          return r;
        }) as Fn
    );

    const m = await t.as.post(`${base(t)}/bank-statements/${txnId}/match`, {
      matchedType: "bill",
      matchedId: billId,
    });
    expect(m.status, m.text).toBe(409);
    expect(JSON.stringify(m.body)).toContain("PAYMENT_NOT_ACTIVE");
    await assertNothingMatched(t, glAccountId, txnId, [billId]);
    const pays = await h.sql<{ kind: string; status: string }>(
      `SELECT kind, status FROM bill_payments WHERE bill_id = $1 ORDER BY kind`,
      [billId]
    );
    expect(pays.map((p) => `${p.kind}:${p.status}`)).toEqual(["payment:voided", "reversal:active"]);

    // The line is not stranded: matching again (no interference) succeeds.
    restore();
    const again = await t.as.post(`${base(t)}/bank-statements/${txnId}/match`, {
      matchedType: "bill",
      matchedId: billId,
    });
    expect(again.status, again.text).toBe(201);
    expect(await liveMatches(txnId)).toHaveLength(1);
  });

  it("a split match with the second payment voided in the gap reverses the first payment", async () => {
    const { t, bankId, glAccountId } = await setup();
    const bills = [await newBill(t, "Acme Hosting LLC"), await newBill(t, "Beta Supplies LLC")];
    const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
      bankAccountId: bankId,
      csvContent: "Date,Description,Debit,Credit\n2026-10-18,VENDOR SPLIT,2100.00,",
      acknowledgeAmbiguity: true,
    });
    expect(imp.status, imp.text).toBe(201);
    const [txn] = await h.sql<{ id: string }>(
      `SELECT id FROM bank_transactions WHERE company_id = $1 AND description = 'VENDOR SPLIT'`,
      [t.company.id]
    );
    let calls = 0;
    let compensated = 0;
    await wrapService(
      "bills.recordPayment",
      (original) =>
        (async (...a: never[]) => {
          const r = await original(...a);
          calls += 1;
          if (calls === 2) await voidBill(t, bills[1], paymentIdOf(r));
          return r;
        }) as Fn
    );
    await wrapService(
      "bills.reversePayment",
      (original) =>
        (async (...a: never[]) => {
          compensated += 1;
          return original(...a);
        }) as Fn
    );

    const m = await t.as.post(`${base(t)}/bank-statements/${txn.id}/match`, {
      allocations: bills.map((id) => ({ type: "bill", id, amount: "1050.00" })),
    });
    expect(m.status, m.text).toBe(409);
    expect(JSON.stringify(m.body)).toContain("PAYMENT_NOT_ACTIVE");
    expect(compensated, "compensation reverses both recorded payments").toBe(2);
    await assertNothingMatched(t, glAccountId, txn.id, bills);
    const first = await h.sql<{ kind: string; status: string }>(
      `SELECT kind, status FROM bill_payments WHERE bill_id = $1 ORDER BY kind`,
      [bills[0]]
    );
    expect(first.map((p) => `${p.kind}:${p.status}`)).toEqual([
      "payment:voided",
      "reversal:active",
    ]);
  });

  it("refuses a match whose invoice payment was reversed before the match insert", async () => {
    const { t, bankId } = await setup();
    const c = await t.as.post(`${base(t)}/invoices`, {
      customerName: "Gap Customer LLC",
      date: "2026-10-01",
      dueDate: "2026-10-31",
      lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(c.status, c.text).toBe(200);
    const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
    expect(s.status, s.text).toBe(200);
    const txnId = await importLine(t, bankId, "CUSTOMER RECEIPT", "in");
    await wrapService(
      "invoices.recordPayment",
      (original) =>
        (async (...a: never[]) => {
          const r = (await original(...a)) as { payment: { id: string } };
          const { reverseInvoicePayment } =
            await import("../../server/services/invoice-payment.service");
          await reverseInvoicePayment({
            companyId: t.company.id,
            paymentId: r.payment.id,
            actorId: await actorId(t),
            reason: "T-440 reverse",
          });
          return r;
        }) as Fn
    );

    const m = await t.as.post(`${base(t)}/bank-statements/${txnId}/match`, {
      matchedType: "invoice",
      matchedId: c.body.id,
    });
    expect(m.status, m.text).toBe(409);
    expect(JSON.stringify(m.body)).toContain("PAYMENT_NOT_ACTIVE");
    expect(await liveMatches(txnId)).toHaveLength(0);
    const [line] = await h.sql<{ is_reconciled: boolean }>(
      `SELECT is_reconciled FROM bank_transactions WHERE id = $1`,
      [txnId]
    );
    expect(line.is_reconciled).toBe(false);
    const [inv] = await h.sql<{ status: string }>(`SELECT status FROM invoices WHERE id = $1`, [
      c.body.id,
    ]);
    expect(inv.status).toBe("sent");
    const [open] = await h.sql<{ n: string }>(
      `SELECT COALESCE(SUM(amount), 0)::text AS n FROM invoice_payments WHERE invoice_id = $1`,
      [c.body.id]
    );
    expect(Number(open.n)).toBe(0);
  });

  it.skipIf(process.env.HARNESS_MODE !== "postgres")(
    "a void racing the match insert never leaves an active match on a voided payment",
    async () => {
      const { t, bankId } = await setup();
      let pending: Promise<unknown> | null = null;
      let billId = "";
      // Start the void right after the payment is recorded, without waiting: it now races the
      // match-insert transaction. Either side may win; neither may deadlock.
      await wrapService(
        "bills.recordPayment",
        (original) =>
          (async (...a: never[]) => {
            const r = await original(...a);
            pending = voidBill(t, billId, paymentIdOf(r)).then(
              () => "voided",
              (e: any) => String(e?.code ?? e)
            );
            return r;
          }) as Fn
      );
      const outcomes: string[] = [];
      for (let i = 0; i < 6; i++) {
        billId = await newBill(t, `Race Vendor ${i}`);
        const txnId = await importLine(t, bankId, `RACE ${i}`, "out");
        const m = await t.as.post(`${base(t)}/bank-statements/${txnId}/match`, {
          matchedType: "bill",
          matchedId: billId,
        });
        const voidOutcome = (await pending) as string;
        expect(m.text + voidOutcome).not.toMatch(/40P01|deadlock/i);
        const [pay] = await h.sql<{ status: string }>(
          `SELECT status FROM bill_payments WHERE bill_id = $1 AND kind = 'payment'`,
          [billId]
        );
        if (m.status === 201) {
          // Match won: the void is refused and the payment is still active.
          expect(voidOutcome).toBe("PAYMENT_BANK_MATCHED");
          expect(pay.status).toBe("active");
          expect(await liveMatches(txnId)).toHaveLength(1);
          outcomes.push("match");
        } else {
          // Void won: the match is refused and leaves nothing behind.
          expect(m.status, m.text).toBe(409);
          expect(JSON.stringify(m.body)).toContain("PAYMENT_NOT_ACTIVE");
          expect(voidOutcome).toBe("voided");
          expect(pay.status).toBe("voided");
          expect(await liveMatches(txnId)).toHaveLength(0);
          outcomes.push("void");
        }
        pending = null;
      }
      expect(outcomes).toHaveLength(6);
    }
  );
});
