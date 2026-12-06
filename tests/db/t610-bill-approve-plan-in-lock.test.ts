/**
 * T-610: approving a bill builds its posting plan from the locked row and lines (inside the
 * transaction, after SELECT ... FOR UPDATE), so a PATCH of the pending bill that lands just before
 * the lock cannot leave a journal posted from stale lines.
 *
 * The interleave is made deterministic by wrapping withLedgerTx: the first call edits the bill
 * through the real PATCH route and then opens the transaction. On the old code the plan was already
 * built from the unlocked read, so the journal carried the old amount.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const hoisted = vi.hoisted(() => ({ beforeLock: null as null | (() => Promise<void>) }));

vi.mock("../../server/ledger", async (importOriginal) => {
  const mod = await importOriginal<typeof import("../../server/ledger")>();
  return {
    ...mod,
    withLedgerTx: (async (...args: Parameters<typeof mod.withLedgerTx>) => {
      const hook = hoisted.beforeLock;
      hoisted.beforeLock = null;
      if (hook) await hook();
      return mod.withLedgerTx(...args);
    }) as typeof mod.withLedgerTx,
  };
});

const h = useHarness();

afterEach(() => {
  hoisted.beforeLock = null;
});

describe("T-610 bill approve plans inside the lock", () => {
  it("an edit that lands before the lock is what gets posted", async () => {
    const t = await h.createTenant();
    const b = await t.as.post(`/api/companies/${t.company.id}/bills`, {
      vendor_name: "Race Vendor",
      bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
      bill_date: "2026-01-15",
      due_date: "2026-02-14",
      line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 5 }],
    });
    expect(b.status, b.text).toBe(200);
    expect(b.body.status).toBe("pending");

    hoisted.beforeLock = async () => {
      const p = await t.as.patch(`/api/bills/${b.body.id}`, {
        line_items: [{ description: "Hosting", quantity: 1, unit_price: 5000, vat_rate: 5 }],
      });
      expect(p.status, p.text).toBe(200);
    };
    const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
    // Either outcome is safe; a journal from the old lines is not.
    expect([200, 409], a.text).toContain(a.status);

    const rows = await h.sql<{ total: string }>(
      `SELECT COALESCE(SUM(jl.credit),0)::text AS total
         FROM journal_entries je JOIN journal_lines jl ON jl.entry_id = je.id
        WHERE je.company_id = $1 AND je.source = 'bill' AND je.source_id = $2`,
      [t.company.id, b.body.id]
    );
    if (a.status === 200) expect(Number(rows[0].total)).toBe(5250);
    else expect(Number(rows[0].total)).toBe(0);
  });
});
