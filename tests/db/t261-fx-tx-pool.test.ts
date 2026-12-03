/**
 * T-261: FX reads inside a ledger transaction must use the transaction handle. The PO goods
 * receipt (inventory.onGoodsReceived) resolved fx.convert without { tx } while holding the
 * receipt's ledger transaction, so the rate read went through the global pool. With a pool of one
 * connection that self-deadlocks (and under load it exhausts the pool).
 *
 * Pinned to a single-connection pool (set before the harness imports server/db.ts).
 *
 * Payroll: the same bug in payroll calculate was fixed by T-258 (PR #559) and is pinned there
 * (R09-19); this file covers the goods-receipt path and the optional tx on the line builders.
 */
process.env.DB_POOL_MAX = "1";

import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();

describe("T-261 fx reads use the ledger transaction", () => {
  it("receives a USD purchase order under a pool of 1 and values stock in AED", async () => {
    const t = await h.createTenant();
    await h.sql(
      `INSERT INTO exchange_rates (company_id, base_currency, target_currency, rate_type, rate, date)
       VALUES ($1, 'USD', 'AED', 'spot', 3.5, now() AT TIME ZONE 'UTC')`,
      [t.company.id]
    );
    const p = await t.as.post(`/api/companies/${t.company.id}/products`, {
      name: "USD Widget",
      unitPrice: 100,
      costPrice: 0,
    });
    expect(p.status, p.text).toBe(200);
    const po = await t.as.post(`/api/companies/${t.company.id}/purchase-orders`, {
      vendorName: "USD Supplier",
      date: dubaiToday(),
      currency: "USD",
      lines: [
        { description: "Widget", quantity: 4, unitPrice: 25, vatRate: 0, productId: p.body.id },
      ],
    });
    expect([200, 201], po.text).toContain(po.status);
    const ap = await t.as.post(`/api/purchase-orders/${po.body.id}/approve`, {});
    expect(ap.status, ap.text).toBe(200);

    // Pre-fix this timed out / 500'd on the single-connection pool.
    const rec = await t.as.post(`/api/purchase-orders/${po.body.id}/receive`, {});
    expect(rec.status, rec.text).toBe(200);

    // 4 x 25 USD = 100 USD at 3.5 = 350.00 AED.
    const mv = await h.sql<{ total: string }>(
      `SELECT total_cost::text AS total FROM inventory_movements
        WHERE company_id = $1 AND source_type = 'po_receipt'`,
      [t.company.id]
    );
    expect(mv).toHaveLength(1);
    expect(Number(mv[0].total)).toBe(350);
    const je = await h.sql<{ debit: string }>(
      `SELECT COALESCE(SUM(jl.debit), 0)::text AS debit
         FROM journal_lines jl JOIN journal_entries e ON e.id = jl.entry_id
        WHERE e.company_id = $1 AND e.source = 'po_receipt'`,
      [t.company.id]
    );
    expect(Number(je[0].debit)).toBe(350);
  });

  // T-254f: the line builders read accounts, contacts and the base currency on the passed
  // transaction. Under a pool of ONE connection a read that fell back to the pool would hang while
  // the transaction holds the connection, and an account created in the uncommitted transaction is
  // invisible to any other connection.
  it("buildManualJournalLines reads an account created in the same uncommitted tx", async () => {
    const t = await h.createTenant();
    const { withLedgerTx } = await import("../../server/ledger");
    const { buildManualJournalLines } = await import("../../server/services/journal-lines.service");
    const { sql } = await import("drizzle-orm");
    const out = await withLedgerTx(async (tx) => {
      const res = (await tx.execute(
        sql`INSERT INTO accounts (company_id, code, name_en, type)
            VALUES (${t.company.id}, '4999', 'Uncommitted income', 'income') RETURNING id`
      )) as unknown as { rows?: Array<{ id: string }> } | Array<{ id: string }>;
      const id = (Array.isArray(res) ? res : res.rows)![0].id;
      return buildManualJournalLines(
        t.company.id,
        dubaiToday(),
        [{ accountId: id, credit: "100.00", vatTreatment: "standard" }],
        tx
      );
    });
    // The income line plus its derived output-VAT leg (the VAT account is read in the tx too).
    expect(out).toHaveLength(2);
    expect(out[1]).toMatchObject({ systemVat: true });
  });

  it("buildEntryLines checks the contra account on the passed tx", async () => {
    const t = await h.createTenant();
    const { withLedgerTx } = await import("../../server/ledger");
    const { buildEntryLines } = await import("../../server/services/bank-reconciliation.service");
    const { sql } = await import("drizzle-orm");
    const { randomUUID } = await import("node:crypto");
    const out = await withLedgerTx(async (tx) => {
      const res = (await tx.execute(
        sql`INSERT INTO accounts (company_id, code, name_en, type)
            VALUES (${t.company.id}, '5998', 'Uncommitted expense', 'expense') RETURNING id`
      )) as unknown as { rows?: Array<{ id: string }> } | Array<{ id: string }>;
      const id = (Array.isArray(res) ? res : res.rows)![0].id;
      return buildEntryLines(
        {
          companyId: t.company.id,
          amount: "-50.00",
          description: "Uncommitted contra",
          transactionDate: new Date(`${dubaiToday()}T00:00:00.000Z`),
        } as never,
        { glAccountId: randomUUID(), currency: "AED", baseCurrency: "AED" } as never,
        { accountId: id },
        tx
      );
    });
    expect(out.contraAccountId).toBeTruthy();
    expect(out.lines).toHaveLength(2);
  });

  // The fee (5110), FX loss (5140) and input-VAT (1050) lookups are accountIdByCode reads that
  // must run on the tx: the accounts exist only in the uncommitted transaction (created here when
  // the tenant's chart does not already carry them) and the pool has a single connection.
  it("buildEntryLines resolves the fee, FX and VAT accounts on the passed tx", async () => {
    const t = await h.createTenant();
    const { withLedgerTx } = await import("../../server/ledger");
    const { buildEntryLines } = await import("../../server/services/bank-reconciliation.service");
    const { sql } = await import("drizzle-orm");
    const { randomUUID } = await import("node:crypto");
    type Rows = { rows?: Array<{ id: string }> } | Array<{ id: string }>;
    const out = await withLedgerTx(async (tx) => {
      const ensure = async (code: string, type: string) => {
        await tx.execute(
          sql`INSERT INTO accounts (company_id, code, name_en, type)
              SELECT ${t.company.id}, ${code}, ${"Tx account " + code}, ${type}
               WHERE NOT EXISTS (
                 SELECT 1 FROM accounts WHERE company_id = ${t.company.id} AND code = ${code})`
        );
      };
      await ensure("5110", "expense");
      await ensure("5140", "expense");
      await ensure("1050", "asset");
      const res = (await tx.execute(
        sql`INSERT INTO accounts (company_id, code, name_en, type)
            VALUES (${t.company.id}, '5997', 'Uncommitted contra 2', 'expense') RETURNING id`
      )) as unknown as Rows;
      const id = (Array.isArray(res) ? res : res.rows)![0].id;
      return buildEntryLines(
        {
          companyId: t.company.id,
          amount: "-105.00",
          description: "Fee, FX and VAT",
          transactionDate: new Date(`${dubaiToday()}T00:00:00.000Z`),
        } as never,
        { glAccountId: randomUUID(), currency: "AED", baseCurrency: "AED" } as never,
        {
          accountId: id,
          bankFeeFils: 100,
          // The bank moved 104.00 net of the fee; the contra is worth 103.00: a 1.00 FX loss.
          contraAmountFils: 10300,
          vatTreatment: "standard",
        },
        tx
      );
    });
    // bank credit, fee debit, FX-loss debit, input-VAT debit, contra debit.
    expect(out.lines).toHaveLength(5);
    expect(out.vat).toMatchObject({ treatment: "standard" });
    expect(out.lines.filter((l) => (l as { systemVat?: boolean }).systemVat)).toHaveLength(1);
  });

  it("buildManualJournalLines checks a contact created in the same uncommitted tx", async () => {
    const t = await h.createTenant();
    const { withLedgerTx } = await import("../../server/ledger");
    const { buildManualJournalLines } = await import("../../server/services/journal-lines.service");
    const { sql } = await import("drizzle-orm");
    type Rows = { rows?: Array<{ id: string }> } | Array<{ id: string }>;
    const first = (res: unknown) => {
      const r = res as Rows;
      return (Array.isArray(r) ? r : r.rows)![0].id;
    };
    const out = await withLedgerTx(async (tx) => {
      const accountId = first(
        await tx.execute(
          sql`INSERT INTO accounts (company_id, code, name_en, type)
              VALUES (${t.company.id}, '4998', 'Uncommitted income 2', 'income') RETURNING id`
        )
      );
      const contactId = first(
        await tx.execute(
          sql`INSERT INTO customer_contacts (company_id, name)
              VALUES (${t.company.id}, 'Uncommitted customer') RETURNING id`
        )
      );
      return buildManualJournalLines(
        t.company.id,
        dubaiToday(),
        [{ accountId, credit: "100.00", contactId, contactType: "customer" }],
        tx
      );
    });
    expect(out).toHaveLength(1);
  });
});
