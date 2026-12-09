process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || "8";

/**
 * T-524: two bank lines matched at the same moment to one open document can never double-settle
 * it. Both lines are for the full document amount; fired together, exactly one match succeeds and
 * the other is refused and left unmatched, with one payment row, no journal entry for the refused
 * line, and the GL control account (2010 / 1040) tying to the settlement open balance.
 * Needs real Postgres (skipped under PGlite).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { accountByCode, ledgerTotals, useHarness, type Tenant } from "./harness";
import { payableOpenSql, receivableOpenSql } from "../../server/reporting/settlement";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function setup() {
  const t = await h.createTenant({ name: "T524" });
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
  return { t, bankId: acct.body.id as string };
}

async function importTwoLines(t: Tenant, bankId: string, side: "out" | "in") {
  const row = (d: string) =>
    side === "out" ? `2026-10-18,${d},1050.00,` : `2026-10-18,${d},,1050.00`;
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: bankId,
    csvContent: ["Date,Description,Debit,Credit", row("RACE LINE ONE"), row("RACE LINE TWO")].join(
      "\n"
    ),
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const lines = await h.sql<{ id: string }>(
    `SELECT id FROM bank_transactions WHERE company_id = $1 ORDER BY description`,
    [t.company.id]
  );
  expect(lines).toHaveLength(2);
  return lines.map((l) => l.id);
}

async function liveMatches(txnId: string) {
  return h.sql<{ id: string }>(
    `SELECT id FROM bank_transaction_matches WHERE bank_transaction_id = $1
        AND status IN ('active','pending')`,
    [txnId]
  );
}

async function entryCount(t: Tenant) {
  const [r] = await h.sql<{ n: string }>(
    `SELECT COUNT(*)::text AS n FROM journal_entries WHERE company_id = $1 AND status = 'posted'`,
    [t.company.id]
  );
  return Number(r.n);
}

async function glTotals(t: Tenant, code: string) {
  const acc = await accountByCode(t, code);
  const [r] = await h.sql<{ debit: string; credit: string }>(
    `SELECT COALESCE(SUM(jl.debit), 0)::text AS debit, COALESCE(SUM(jl.credit), 0)::text AS credit
       FROM journal_lines jl JOIN journal_entries je ON je.id = jl.entry_id
      WHERE je.company_id = $1 AND je.status = 'posted' AND jl.account_id = $2`,
    [t.company.id, acc.id]
  );
  return { debit: Number(r.debit), credit: Number(r.credit) };
}

/** Fire both matches together; assert one winner, one refusal and the loser left unmatched. */
async function fire(t: Tenant, ids: string[], matchedType: "bill" | "invoice", docId: string) {
  const entriesBefore = await entryCount(t);
  const results = await Promise.all(
    ids.map((id) =>
      t.as.post(`${base(t)}/bank-statements/${id}/match`, { matchedType, matchedId: docId })
    )
  );
  const summary = results.map((r) => `${r.status} ${r.text}`).join(" | ");
  const winners = results.filter((r) => r.status >= 200 && r.status < 300);
  const refused = results.filter((r) => r.status >= 400);
  expect(winners.length, `expected exactly one 2xx: ${summary}`).toBe(1);
  expect(refused.length, `expected exactly one refusal: ${summary}`).toBe(1);
  const winnerId = ids[results.indexOf(winners[0])];
  const loserId = ids[results.indexOf(refused[0])];

  expect(await liveMatches(winnerId)).toHaveLength(1);
  expect(await liveMatches(loserId)).toHaveLength(0);
  const [loser] = await h.sql<{ is_reconciled: boolean; matched_journal_entry_id: string | null }>(
    `SELECT is_reconciled, matched_journal_entry_id FROM bank_transactions WHERE id = $1`,
    [loserId]
  );
  expect(loser.is_reconciled).toBe(false);
  expect(loser.matched_journal_entry_id).toBeNull();
  // Exactly one new posted entry (the winner's payment); none for the refused line.
  expect(await entryCount(t)).toBe(entriesBefore + 1);
  return { winnerId, loserId };
}

describe("T-524 concurrent bank matches to one open document", () => {
  it("two lines racing for one bill settle it once", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const { t, bankId } = await setup();
    const created = await t.as.post(`${base(t)}/bills`, {
      vendor_name: "Race Vendor LLC",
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
    const ids = await importTwoLines(t, bankId, "out");

    await fire(t, ids, "bill", billId);

    const pays = await h.sql<{ kind: string; status: string; amount: string }>(
      `SELECT kind, status, amount::text FROM bill_payments WHERE bill_id = $1`,
      [billId]
    );
    expect(pays.filter((p) => p.kind === "payment")).toHaveLength(1);
    expect(pays.reduce((s, p) => s + Number(p.amount), 0)).toBeCloseTo(1050, 2);

    const [open] = await h.sql<{ open: string }>(
      `SELECT ${payableOpenSql("b")}::text AS open FROM vendor_bills b WHERE b.id = $1`,
      [billId]
    );
    expect(Number(open.open)).toBeCloseTo(0, 2);
    const gl = await glTotals(t, "2010");
    expect(gl.credit - gl.debit).toBeCloseTo(Number(open.open), 2);
    const totals = await ledgerTotals(t.company.id);
    expect(totals.debit).toBeCloseTo(totals.credit, 2);
  });

  it("two lines racing for one invoice settle it once", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const { t, bankId } = await setup();
    const c = await t.as.post(`${base(t)}/invoices`, {
      customerName: "Race Customer LLC",
      date: "2026-10-01",
      dueDate: "2026-10-31",
      lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(c.status, c.text).toBe(200);
    const invoiceId = c.body.id as string;
    const s = await t.as.patch(`/api/invoices/${invoiceId}/status`, { status: "sent" });
    expect(s.status, s.text).toBe(200);
    const ids = await importTwoLines(t, bankId, "in");

    await fire(t, ids, "invoice", invoiceId);

    const pays = await h.sql<{ amount: string }>(
      `SELECT amount::text FROM invoice_payments WHERE invoice_id = $1`,
      [invoiceId]
    );
    expect(pays).toHaveLength(1);
    expect(Number(pays[0].amount)).toBeCloseTo(1050, 2);

    const [open] = await h.sql<{ open: string }>(
      `SELECT ${receivableOpenSql("i")}::text AS open FROM invoices i WHERE i.id = $1`,
      [invoiceId]
    );
    expect(Number(open.open)).toBeCloseTo(0, 2);
    const gl = await glTotals(t, "1040");
    expect(gl.debit - gl.credit).toBeCloseTo(Number(open.open), 2);
    const totals = await ledgerTotals(t.company.id);
    expect(totals.debit).toBeCloseTo(totals.credit, 2);
  });
});
