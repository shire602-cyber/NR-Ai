process.env.DB_POOL_MAX = process.env.DB_POOL_MAX || "8";

/**
 * T-627: two bank lines for the same amount racing to match ONE journal entry. Applying a match
 * locks the bank line, then the target journal entry (FOR UPDATE), and re-checks "already taken"
 * inside that transaction, so exactly one wins and the other gets 409 ENTRY_ALREADY_MATCHED.
 * The race needs real Postgres (skipped under PGlite, pool max 1); the sequential case runs
 * everywhere and pins the same error code.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, postJournalEntry, useHarness, type Tenant } from "./harness";
import { provide, resolve } from "../../server/platform/service-registry";

const h = useHarness();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

async function setup(name = "T627", lineAmount = "500.00", side: "out" | "in" = "out") {
  const t = await h.createTenant({ name });
  const acct = await t.as.post(`${base(t)}/bank-accounts`, {
    nameEn: "Main current",
    bankName: "Emirates NBD",
    currency: "AED",
  });
  expect(acct.status, acct.text).toBe(201);
  const imp = await t.as.post(`${base(t)}/bank-statements/import`, {
    bankAccountId: acct.body.id,
    csvContent: [
      "Date,Description,Debit,Credit",
      ...["RACE LINE ONE", "RACE LINE TWO"].map((d) =>
        side === "out" ? `2026-10-18,${d},${lineAmount},` : `2026-10-18,${d},,${lineAmount}`
      ),
    ].join("\n"),
    acknowledgeAmbiguity: true,
  });
  expect(imp.status, imp.text).toBe(201);
  const lines = await h.sql<{ id: string }>(
    `SELECT id FROM bank_transactions WHERE company_id = $1 ORDER BY description`,
    [t.company.id]
  );
  expect(lines).toHaveLength(2);
  if (side === "in")
    return { t, ids: lines.map((l) => l.id), entryId: "", glId: acct.body.glAccountId as string };
  const entry = await postJournalEntry(t, {
    date: "2026-10-18",
    lines: [
      { accountId: acct.body.glAccountId as string, credit: 500 },
      { code: "5100", debit: 500 },
    ],
  });
  return {
    t,
    ids: lines.map((l) => l.id),
    entryId: entry.id,
    glId: acct.body.glAccountId as string,
  };
}

const matchBody = (entryId: string) => ({ matchedType: "journal", matchedId: entryId });
const live = (entryId: string) =>
  h.sql<{ id: string }>(
    `SELECT id FROM bank_transaction_matches WHERE journal_entry_id = $1
        AND status IN ('active','pending')`,
    [entryId]
  );

describe("T-627 one journal entry, one bank line", () => {
  it("a second line is refused with ENTRY_ALREADY_MATCHED after the first matched", async () => {
    const { t, ids, entryId } = await setup();
    const a = await t.as.post(`${base(t)}/bank-statements/${ids[0]}/match`, matchBody(entryId));
    expect(a.status, a.text).toBe(201);
    const b = await t.as.post(`${base(t)}/bank-statements/${ids[1]}/match`, matchBody(entryId));
    expect(b.status, b.text).toBe(409);
    expect(b.body.code).toBe("ENTRY_ALREADY_MATCHED");
    expect(await live(entryId)).toHaveLength(1);
  });

  it("two lines racing for one entry: exactly one wins, the other gets 409", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const { t, ids, entryId } = await setup();
    const results = await Promise.all(
      ids.map((id) => t.as.post(`${base(t)}/bank-statements/${id}/match`, matchBody(entryId)))
    );
    const summary = results.map((r) => `${r.status} ${r.text}`).join(" | ");
    const winners = results.filter((r) => r.status === 201);
    const refused = results.filter((r) => r.status === 409);
    expect(winners, summary).toHaveLength(1);
    expect(refused, summary).toHaveLength(1);
    expect(refused[0].body.code).toBe("ENTRY_ALREADY_MATCHED");
    expect(await live(entryId)).toHaveLength(1);
    const reconciled = await h.sql<{ n: string }>(
      `SELECT COUNT(*)::text AS n FROM bank_transactions WHERE company_id = $1 AND is_reconciled`,
      [t.company.id]
    );
    expect(Number(reconciled[0].n)).toBe(1);
  });

  it("a foreign tenant's entry is a 404", async () => {
    const a = await setup("T627A");
    const b = await setup("T627B");
    const r = await b.t.as.post(
      `${base(b.t)}/bank-statements/${b.ids[0]}/match`,
      matchBody(a.entryId)
    );
    expect(r.status, r.text).toBe(404);
    expect(await live(a.entryId)).toHaveLength(0);
  });

  describe("receipt target", () => {
    async function postedReceipt(t: Tenant, glId: string) {
      const exp = await accountByCode(t, "5010");
      const c = await t.as.post(`${base(t)}/receipts`, {
        merchant: "Vendor",
        date: "2026-10-18",
        amount: 500,
        vatAmount: 0,
        invoiceNumber: `T627-${Math.random().toString(36).slice(2, 8)}`,
      });
      expect(c.status, c.text).toBe(200);
      const p = await t.as.post(`/api/receipts/${c.body.id}/post`, {
        accountId: exp.id,
        paymentAccountId: glId,
      });
      expect(p.status, p.text).toBe(200);
      const [r] = await h.sql<{ journal_entry_id: string }>(
        `SELECT journal_entry_id FROM receipts WHERE id = $1`,
        [c.body.id]
      );
      return { receiptId: c.body.id as string, entryId: r.journal_entry_id };
    }

    it("a receipt's entry cannot also be matched as a journal by another line", async () => {
      const { t, ids, glId } = await setup("T627R1");
      const { receiptId, entryId } = await postedReceipt(t, glId);
      const a = await t.as.post(`${base(t)}/bank-statements/${ids[0]}/match`, {
        matchedType: "receipt",
        matchedId: receiptId,
      });
      expect(a.status, a.text).toBe(201);
      const b = await t.as.post(`${base(t)}/bank-statements/${ids[1]}/match`, matchBody(entryId));
      expect(b.status, b.text).toBe(409);
      expect(b.body.code).toBe("ENTRY_ALREADY_MATCHED");
      expect(await live(entryId)).toHaveLength(1);
    });

    it("two lines racing for one receipt: exactly one wins", async (ctx) => {
      ctx.skip(!h.concurrencySupported);
      const { t, ids, glId } = await setup("T627R2");
      const { receiptId, entryId } = await postedReceipt(t, glId);
      const results = await Promise.all(
        ids.map((id) =>
          t.as.post(`${base(t)}/bank-statements/${id}/match`, {
            matchedType: "receipt",
            matchedId: receiptId,
          })
        )
      );
      const summary = results.map((r) => `${r.status} ${r.text}`).join(" | ");
      expect(
        results.filter((r) => r.status === 201),
        summary
      ).toHaveLength(1);
      expect(
        results.filter((r) => r.status === 409),
        summary
      ).toHaveLength(1);
      expect(await live(entryId)).toHaveLength(1);
    });
  });

  /**
   * Deterministic interleaving: after A's payment entry E commits (line A is "processing" with no
   * match row yet), line B journal-matches E; then A's final transaction runs and is refused.
   * The payment is NOT rolled back: the reversal is refused because B now claims E, so the
   * payment and E stay live and belong to B's match.
   */
  async function interleave(
    service: "invoices.recordPayment" | "bills.recordPayment",
    t: Tenant,
    ids: string[],
    docId: string,
    matchedType: "invoice" | "bill",
    entryOf: () => Promise<string>
  ) {
    const original = resolve<(input: unknown) => Promise<unknown>>(service);
    let bResult: { status: number; text: string } | null = null;
    provide(
      service,
      async (input: unknown) => {
        const r = await original(input);
        bResult = await t.as.post(
          `${base(t)}/bank-statements/${ids[1]}/match`,
          matchBody(await entryOf())
        );
        return r;
      },
      { replace: true }
    );
    let a;
    try {
      a = await t.as.post(`${base(t)}/bank-statements/${ids[0]}/match`, {
        matchedType,
        matchedId: docId,
      });
    } finally {
      provide(service, original as never, { replace: true });
    }
    expect(bResult, `A said ${a.status} ${a.text}`).not.toBeNull();
    expect(bResult!.status, bResult!.text).toBe(201);
    expect(a.status, a.text).toBe(409);
    expect(a.body.code).toBe("ENTRY_ALREADY_MATCHED");
    const live1 = await h.sql<{ bank_transaction_id: string }>(
      `SELECT bank_transaction_id FROM bank_transaction_matches
        WHERE company_id = $1 AND status IN ('active','pending')`,
      [t.company.id]
    );
    expect(live1.map((r) => r.bank_transaction_id)).toEqual([ids[1]]);
    const [lineA] = await h.sql<{
      is_reconciled: boolean;
      matched_type: string | null;
      match_status: string;
    }>(`SELECT is_reconciled, matched_type, match_status FROM bank_transactions WHERE id = $1`, [
      ids[0],
    ]);
    expect(lineA.is_reconciled).toBe(false);
    // T-713: the 'processing' claim is released and the status restored.
    expect(lineA.matched_type).toBeNull();
    expect(lineA.match_status).toBe("unmatched");
    const entryId = await entryOf();
    const [e] = await h.sql<{ reversed_by_entry_id: string | null }>(
      `SELECT reversed_by_entry_id FROM journal_entries WHERE id = $1`,
      [entryId]
    );
    expect(e.reversed_by_entry_id).toBeNull();
  }

  it("invoice path: a payment entry journal-matched mid-apply is refused, payment stays", async () => {
    const { t, ids } = await setup("T627I", "1050.00", "in");
    const c = await t.as.post(`${base(t)}/invoices`, {
      customerName: "Race Customer LLC",
      date: "2026-10-01",
      dueDate: "2026-10-31",
      lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 5 }],
    });
    expect(c.status, c.text).toBe(200);
    const s = await t.as.patch(`/api/invoices/${c.body.id}/status`, { status: "sent" });
    expect(s.status, s.text).toBe(200);
    const entryOf = async () =>
      (
        await h.sql<{ journal_entry_id: string }>(
          `SELECT journal_entry_id FROM invoice_payments WHERE invoice_id = $1`,
          [c.body.id]
        )
      )[0].journal_entry_id;
    await interleave("invoices.recordPayment", t, ids, c.body.id, "invoice", entryOf);
    const pays = await h.sql<{ id: string }>(
      `SELECT id FROM invoice_payments WHERE invoice_id = $1`,
      [c.body.id]
    );
    expect(pays).toHaveLength(1);
    const [inv] = await h.sql<{ status: string }>(`SELECT status FROM invoices WHERE id = $1`, [
      c.body.id,
    ]);
    expect(inv.status).toBe("paid");
  });

  it("bill path: a payment entry journal-matched mid-apply is not reversed by the rollback", async () => {
    const { t, ids } = await setup("T627B", "1050.00", "out");
    const created = await t.as.post(`${base(t)}/bills`, {
      vendor_name: "Race Vendor LLC",
      vendor_trn: "100000000000003",
      bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
      bill_date: "2026-10-01",
      due_date: "2026-10-31",
      line_items: [{ description: "Service", quantity: 1, unit_price: 1000, vat_rate: 5 }],
    });
    expect(created.status, created.text).toBe(200);
    const billId = created.body.id as string;
    const appr = await t.as.post(`/api/bills/${billId}/approve`, {});
    expect(appr.status, appr.text).toBe(200);
    const entryOf = async () =>
      (
        await h.sql<{ journal_entry_id: string }>(
          `SELECT je.id AS journal_entry_id FROM journal_entries je
             JOIN bill_payments bp ON bp.id::text = je.source_id::text
            WHERE bp.bill_id = $1 AND bp.kind = 'payment' AND je.source = 'bill_payment'
              AND je.entry_kind IS DISTINCT FROM 'reversal'`,
          [billId]
        )
      )[0].journal_entry_id;
    await interleave("bills.recordPayment", t, ids, billId, "bill", entryOf);
    const pays = await h.sql<{ status: string }>(
      `SELECT status FROM bill_payments WHERE bill_id = $1 AND kind = 'payment'`,
      [billId]
    );
    expect(pays).toEqual([{ status: "active" }]);
    const [bill] = await h.sql<{ status: string }>(
      `SELECT status FROM vendor_bills WHERE id = $1`,
      [billId]
    );
    expect(bill.status).toBe("paid");
  });
});
