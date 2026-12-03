// T-411: voidCreditNote must lock the customer credits (invoice, then credit, then the journal
// advisory lock) before it checks CUSTOMER_CREDIT_USED. Otherwise a void running beside an
// apply/refund reads the stale `remaining` and reverses a credit that was just used.
// Concurrent cases need real Postgres (skipped under PGlite); the sequential case runs on both.
import pg from "pg";
import { describe, expect, it, vi } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-01-20";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const line = { description: "Services", quantity: 1, unitPrice: 100, vatRate: 5 };

async function issueInvoice(t: Tenant, contactId: string): Promise<string> {
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName: "Acme",
    contactId,
    date,
    placeOfSupplyEmirate: "dubai",
    lines: [line],
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  return draft.body.id;
}

/** A fully paid invoice, then a full credit note: the whole 105 becomes a customer credit. */
async function creditNoteWithCredit() {
  const t = await h.createTenant({ companyColumns: { emirate: "dubai" } });
  const contact = await t.as.post(`${base(t)}/customer-contacts`, { name: "Acme" });
  expect(contact.status, contact.text).toBeLessThan(300);
  const paidInvoice = await issueInvoice(t, contact.body.id);
  const bank = await accountByCode(t, "1020");
  const paid = await t.as.post(`${base(t)}/invoices/${paidInvoice}/payments`, {
    date,
    amount: 105,
    exchangeRate: 1,
    paymentAccountId: bank.id,
  });
  expect(paid.status, paid.text).toBe(201);
  const cn = await t.as.post(`${base(t)}/invoices/${paidInvoice}/credit-note`, { date });
  expect(cn.status, cn.text).toBe(201);
  const [credit] = await h.sql<{ id: string }>(
    "SELECT id FROM customer_credits WHERE company_id = $1 AND source_type = 'credit_note' AND source_id = $2",
    [t.company.id, cn.body.id]
  );
  expect(credit, "credit note must create a customer credit").toBeTruthy();
  const openInvoice = await issueInvoice(t, contact.body.id);
  return { t, creditNoteId: cn.body.id as string, creditId: credit.id, openInvoice };
}

async function reversalCount(t: Tenant, creditNoteId: string) {
  const [r] = await h.sql<{ n: string; status: string }>(
    `SELECT (SELECT COUNT(*) FROM journal_entries WHERE company_id = $1 AND source = 'invoice'
               AND source_id = $2 AND reversed_by_entry_id IS NOT NULL)::text AS n,
            (SELECT status FROM invoices WHERE id = $2) AS status`,
    [t.company.id, creditNoteId]
  );
  return { reversals: Number(r.n), status: r.status };
}

async function applyCredit(t: Tenant, creditId: string, invoiceId: string, amountFils: number) {
  const { applyCustomerCredit } = await import("../../server/services/invoice-payment.service");
  return applyCustomerCredit({
    companyId: t.company.id,
    creditId,
    invoiceId,
    amountFils,
    date,
    userId: t.user.id,
  });
}

describe("T-411 voidCreditNote credit lock", () => {
  it("refuses to void once the credit has been applied (sequential)", async () => {
    const { t, creditNoteId, creditId, openInvoice } = await creditNoteWithCredit();
    await applyCredit(t, creditId, openInvoice, 1000);
    const { voidCreditNote } = await import("../../server/services/invoice-posting.service");
    await expect(voidCreditNote(creditNoteId, t.company.id, t.user.id)).rejects.toMatchObject({
      code: "CUSTOMER_CREDIT_USED",
    });
    expect(await reversalCount(t, creditNoteId)).toMatchObject({ reversals: 0 });
    expect((await reversalCount(t, creditNoteId)).status).not.toBe("void");
  });

  it("waits for an uncommitted credit change and then rejects with CUSTOMER_CREDIT_USED", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const { t, creditNoteId, creditId } = await creditNoteWithCredit();
    const { voidCreditNote } = await import("../../server/services/invoice-posting.service");
    const blocker = new pg.Client({ connectionString: h.databaseUrl });
    let voiding: Promise<unknown> | undefined;
    try {
      await blocker.connect();
      await blocker.query("BEGIN");
      const { rows } = await blocker.query<{ pid: number }>(
        "SELECT pg_backend_pid() AS pid, (SELECT id FROM customer_credits WHERE id = $1 FOR UPDATE) AS locked",
        [creditId]
      );
      await blocker.query("UPDATE customer_credits SET remaining = remaining - 10 WHERE id = $1", [
        creditId,
      ]);
      voiding = voidCreditNote(creditNoteId, t.company.id, t.user.id);
      voiding.catch(() => undefined);
      await vi.waitFor(
        async () => {
          const blocked = await h.sql(
            `SELECT 1 FROM pg_stat_activity WHERE datname = current_database()
              AND $1::int = ANY(pg_blocking_pids(pid))`,
            [rows[0].pid]
          );
          expect(blocked).toHaveLength(1);
        },
        { timeout: 8_000, interval: 25 }
      );
      await blocker.query("COMMIT");
    } finally {
      await blocker.query("ROLLBACK").catch(() => undefined);
      await blocker.end();
    }
    const [outcome] = await Promise.allSettled([voiding]);
    expect(outcome.status).toBe("rejected");
    expect((outcome as PromiseRejectedResult).reason).toMatchObject({
      code: "CUSTOMER_CREDIT_USED",
    });
    const state = await reversalCount(t, creditNoteId);
    expect(state.reversals).toBe(0);
    expect(state.status).not.toBe("void");
  });

  it("apply and void started together do not deadlock and exactly one wins", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const { t, creditNoteId, creditId, openInvoice } = await creditNoteWithCredit();
    const { voidCreditNote } = await import("../../server/services/invoice-posting.service");
    const [applied, voided] = await Promise.allSettled([
      applyCredit(t, creditId, openInvoice, 1000),
      voidCreditNote(creditNoteId, t.company.id, t.user.id),
    ]);
    const wins = [applied, voided].filter((r) => r.status === "fulfilled").length;
    expect(wins, JSON.stringify([applied, voided])).toBe(1);
    const loser = [applied, voided].find((r) => r.status === "rejected") as PromiseRejectedResult;
    expect(["CUSTOMER_CREDIT_USED", "CUSTOMER_CREDIT_CLOSED"]).toContain(loser.reason?.code);
    const state = await reversalCount(t, creditNoteId);
    if (voided.status === "fulfilled") {
      expect(state).toMatchObject({ reversals: 1, status: "void" });
    } else {
      expect(state.reversals).toBe(0);
    }
  });
});
