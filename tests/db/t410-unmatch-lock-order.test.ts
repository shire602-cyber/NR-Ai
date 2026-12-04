process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || "6";

/**
 * T-410: bank unmatch locks every bill (and invoice) row of the match group, ordered by id,
 * before any ledger reversal. Bill payment/void paths lock the bill first and the journal
 * second; unmatch used to reverse the first bill's payment (taking the journal-number lock) and
 * only then lock the next bill, the inverse order, which deadlocks against a concurrent void.
 *
 * Seeds one bank line split across two bills. The concurrency cases need real Postgres.
 */
import { randomUUID } from "node:crypto";
import pg from "pg";
import { describe, expect, it } from "vitest";
import { ledgerTotals, useHarness, type Tenant } from "./harness";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function seed() {
  const t = await h.createTenant({ name: "T410" });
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

  const bills: string[] = [];
  for (const vendor of ["Acme Hosting LLC", "Beta Supplies LLC"]) {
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
    bills.push(created.body.id);
  }
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: acct.body.id,
    csvContent: ["Date,Description,Debit,Credit", "2026-10-18,VENDOR RUN,2100.00,"].join("\n"),
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const [txn] = await h.sql<{ id: string }>(
    `SELECT id FROM bank_transactions WHERE company_id = $1 AND description = 'VENDOR RUN'`,
    [t.company.id]
  );
  const m = await t.as.post(`${base(t)}/bank-statements/${txn.id}/match`, {
    allocations: bills.map((id) => ({ type: "bill", id, amount: "1050.00" })),
  });
  expect(m.status, m.text).toBe(201);
  expect(m.body.matches).toHaveLength(2);
  const [low, high] = [...bills].sort();
  return { t, txnId: txn.id as string, low, high, glAccountId: acct.body.glAccountId as string };
}

async function assertConsistentUnmatched(s: Awaited<ReturnType<typeof seed>>) {
  const bills = await h.sql<{ id: string; status: string }>(
    `SELECT id, status FROM vendor_bills WHERE id = ANY($1)`,
    [[s.low, s.high]]
  );
  expect(bills.map((b) => b.status)).toEqual(["approved", "approved"]);
  const net = await h.sql<{ bill_id: string; paid: string }>(
    `SELECT bill_id, COALESCE(SUM(amount), 0)::text AS paid FROM bill_payments
      WHERE bill_id = ANY($1) GROUP BY bill_id`,
    [[s.low, s.high]]
  );
  for (const row of net) expect(Number(row.paid), row.bill_id).toBe(0);
  const live = await h.sql(
    `SELECT 1 FROM bank_transaction_matches WHERE bank_transaction_id = $1
        AND status IN ('active','pending')`,
    [s.txnId]
  );
  expect(live).toHaveLength(0);
  const totals = await ledgerTotals(s.t.company.id);
  expect(totals.debit).toBeCloseTo(totals.credit, 2);
  const bankGl = await h.sql<{ net: string }>(
    `SELECT COALESCE(SUM(jl.debit - jl.credit), 0)::text AS net
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND jl.account_id = $2`,
    [s.t.company.id, s.glAccountId]
  );
  expect(Number(bankGl[0].net)).toBe(0);
}

describe("T-410 bank unmatch lock order", () => {
  it("unmatching a bank line split across two bills reverses both payments", async () => {
    const s = await seed();
    const un = await s.t.as.delete(`${base(s.t)}/bank-statements/${s.txnId}/match`);
    expect(un.status, un.text).toBe(200);
    expect(un.body.reversedPayments).toHaveLength(2);
    await assertConsistentUnmatched(s);
  });

  it("a legacy bill match with a payment but no target id still unmatches", async () => {
    const s = await seed();
    await h.sql(
      `UPDATE bank_transaction_matches SET target_id = NULL
        WHERE bank_transaction_id = $1 AND target_id = $2`,
      [s.txnId, s.high]
    );
    const un = await s.t.as.delete(`${base(s.t)}/bank-statements/${s.txnId}/match`);
    expect(un.status, un.text).toBe(200);
    expect(un.body.reversedPayments).toHaveLength(2);
    await assertConsistentUnmatched(s);
  });

  it.skipIf(process.env.HARNESS_MODE !== "postgres")(
    "unmatch takes all bill locks (by id) before any journal lock",
    async () => {
      const s = await seed();
      // Hold the higher-id bill so unmatch must block while acquiring its up-front bill locks.
      const holder = new pg.Client({ connectionString: h.databaseUrl });
      const probe = new pg.Client({ connectionString: h.databaseUrl });
      await holder.connect();
      await probe.connect();
      try {
        await holder.query("BEGIN");
        await holder.query("SELECT id FROM vendor_bills WHERE id = $1 FOR UPDATE", [s.high]);
        const pending = s.t.as.delete(`${base(s.t)}/bank-statements/${s.txnId}/match`);

        // Wait (up to 20s) for the backend blocked directly behind the holder.
        const holderPid = (await holder.query("SELECT pg_backend_pid() AS pid")).rows[0].pid;
        let blockedPid = 0;
        for (let i = 0; i < 400 && !blockedPid; i++) {
          const r = await probe.query(
            `SELECT pid FROM pg_stat_activity WHERE pg_blocking_pids(pid) @> ARRAY[$1::int]`,
            [holderPid]
          );
          blockedPid = r.rows[0]?.pid ?? 0;
          if (!blockedPid) await new Promise((r2) => setTimeout(r2, 50));
        }
        expect(blockedPid, "unmatch should block on the held bill").toBeGreaterThan(0);

        // The lower-id bill is already locked by the blocked unmatch (up-front, ordered by id)...
        await probe.query("BEGIN");
        await expect(
          probe.query("SELECT id FROM vendor_bills WHERE id = $1 FOR UPDATE NOWAIT", [s.low])
        ).rejects.toMatchObject({ code: "55P03" });
        await probe.query("ROLLBACK");
        // ...and it holds no journal-number advisory lock yet: no ledger call has run.
        const adv = await probe.query(
          `SELECT 1 FROM pg_locks WHERE pid = $1 AND locktype = 'advisory' AND granted`,
          [blockedPid]
        );
        expect(adv.rows).toHaveLength(0);

        await holder.query("ROLLBACK");
        const un = await pending;
        expect(un.status, un.text).toBe(200);
      } finally {
        await holder.query("ROLLBACK").catch(() => undefined);
        await holder.end();
        await probe.end();
      }
      await assertConsistentUnmatched(s);
    }
  );

  it.skipIf(process.env.HARNESS_MODE !== "postgres")(
    "unmatch racing a payment void on the second bill neither deadlocks nor corrupts the ledger",
    async () => {
      const s = await seed();
      const { voidBillPayment } = await import("../../server/services/bill-payment.service");
      const [pay] = await h.sql<{ id: string }>(
        `SELECT id FROM bill_payments WHERE bill_id = $1 AND kind = 'payment' AND status = 'active'`,
        [s.high]
      );
      const actor = await h.sql<{ user_id: string }>(
        `SELECT user_id FROM company_users WHERE company_id = $1 LIMIT 1`,
        [s.t.company.id]
      );
      const results = await Promise.allSettled([
        s.t.as.delete(`${base(s.t)}/bank-statements/${s.txnId}/match`),
        voidBillPayment({
          billId: s.high,
          paymentId: pay.id,
          companyId: s.t.company.id,
          actorId: actor[0].user_id,
          reason: "T-410 race",
        }),
      ]);
      // Exactly one side wins the bill lock; both outcomes are legal, neither may deadlock.
      const [un, voided] = results;
      const text = (r: PromiseSettledResult<any>) =>
        r.status === "fulfilled" ? String(r.value.text) : String(r.reason?.code ?? r.reason);
      expect(text(un)).not.toMatch(/40P01|deadlock/i);
      expect(text(voided)).not.toMatch(/40P01|deadlock/i);
      expect(un.status).toBe("fulfilled");
      const unmatch = (un as PromiseFulfilledResult<any>).value;
      if (unmatch.status === 200) {
        // a) unmatch won the lock: the void finds its payment already voided.
        expect(voided.status).toBe("rejected");
        expect(text(voided)).toMatch(/PAYMENT_ALREADY_VOIDED/);
        await assertConsistentUnmatched(s);
      } else {
        // b) the void won: unmatch is refused as a whole, the other bill stays matched.
        expect(unmatch.status, unmatch.text).toBe(409);
        expect(voided.status).toBe("fulfilled");
        const live = await h.sql(
          `SELECT 1 FROM bank_transaction_matches WHERE bank_transaction_id = $1 AND status = 'active'`,
          [s.txnId]
        );
        expect(live).toHaveLength(2);
        const st = await h.sql<{ id: string; status: string }>(
          `SELECT id, status FROM vendor_bills WHERE id = ANY($1)`,
          [[s.low, s.high]]
        );
        expect(st.find((b) => b.id === s.low)?.status).toBe("paid");
        expect(st.find((b) => b.id === s.high)?.status).toBe("approved");
        const totals = await ledgerTotals(s.t.company.id);
        expect(totals.debit).toBeCloseTo(totals.credit, 2);
      }
    }
  );
});
