/**
 * T-452: a vendor debit note against a bill is capped by what the bill still allows (mirrors the
 * customer side's CREDIT_EXCEEDS_REMAINING), and refused against a bill that is not posted. The bill
 * row is locked FOR UPDATE first, so two concurrent notes cannot both pass the cap. The concurrent
 * case needs real Postgres (skipped on PGlite).
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-01-20";
const SUPPLIER_TRN = "100222333400003";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

const tenant = () =>
  h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });

// One line of 1,000 + 5% VAT: the bill totals AED 1,050.00.
async function createBill(
  t: Tenant,
  approve: boolean,
  foreign?: { currency: string; rate: string }
) {
  const b = await t.as.post(`${base(t)}/bills`, {
    ...(foreign ? { currency: foreign.currency, exchange_rate: foreign.rate } : {}),
    vendor_name: "Cap Vendor",
    vendor_trn: SUPPLIER_TRN,
    bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
    bill_date: date,
    due_date: "2026-12-31",
    line_items: [{ description: "Supplies", quantity: 1, unit_price: 1000, vat_rate: 5 }],
  });
  expect(b.status, b.text).toBe(200);
  if (approve) {
    const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
    expect(a.status, a.text).toBe(200);
  }
  return b.body.id as string;
}

// Net 800 + 5% VAT = AED 840.00 payable.
const postNote = (t: Tenant, billId: string | null, net = 800, currency?: string) =>
  t.as.post(`${base(t)}/debit-notes`, {
    ...(billId ? { bill_id: billId } : { vendor_name: "Cap Vendor" }),
    ...(currency ? { currency } : {}),
    note_date: date,
    reason: "Return",
    lines: [
      {
        description: "Return",
        amount: net,
        vat_rate: 5,
      },
    ],
  });

async function counts(t: Tenant, billId: string | null) {
  const n = await h.sql<{ n: string }>(
    `SELECT count(*)::text n FROM vendor_debit_notes WHERE company_id = $1 AND status <> 'void'
        AND bill_id IS NOT DISTINCT FROM $2`,
    [t.company.id, billId]
  );
  const je = await h.sql<{ n: string }>(
    `SELECT count(*)::text n FROM journal_entries WHERE company_id = $1 AND source = 'vendor_debit_note'`,
    [t.company.id]
  );
  return { notes: Number(n[0].n), entries: Number(je[0].n) };
}

describe("T-452 debit note cap against its bill", () => {
  it("refuses the second over-cap note with DEBIT_NOTE_EXCEEDS_BILL and posts nothing", async () => {
    const t = await tenant();
    const billId = await createBill(t, true);
    const first = await postNote(t, billId);
    expect(first.status, first.text).toBe(201);
    const before = await counts(t, billId);
    const second = await postNote(t, billId);
    expect(second.status, second.text).toBe(409);
    expect(second.body.code).toBe("DEBIT_NOTE_EXCEEDS_BILL");
    expect(await counts(t, billId)).toEqual(before);
    // A smaller note that fits the remaining AED 210.00 (net 200 + VAT 10 = 210) still posts.
    const exact = await postNote(t, billId, 200);
    expect(exact.status, exact.text).toBe(201);
    const over = await postNote(t, billId, 1);
    expect(over.status, over.text).toBe(409);
    expect(over.body.code).toBe("DEBIT_NOTE_EXCEEDS_BILL");
  });

  it("voiding a note frees its share of the bill", async () => {
    const t = await tenant();
    const billId = await createBill(t, true);
    const first = await postNote(t, billId);
    expect(first.status, first.text).toBe(201);
    const blocked = await postNote(t, billId);
    expect(blocked.status, blocked.text).toBe(409);
    const v = await t.as.post(`${base(t)}/debit-notes/${first.body.id}/void`, {
      reason: "Entered in error",
    });
    expect(v.status, v.text).toBe(200);
    const again = await postNote(t, billId);
    expect(again.status, again.text).toBe(201);
  });

  it("refuses a note against a draft, pending, rejected, void or cancelled bill", async () => {
    const t = await tenant();
    // A bill that was created but never approved is not posted.
    const unapprovedId = await createBill(t, false);
    const unapproved = await postNote(t, unapprovedId);
    expect(unapproved.status, unapproved.text).toBe(409);
    expect(unapproved.body.code).toBe("DEBIT_NOTE_BILL_NOT_POSTED");
    for (const status of ["draft", "pending", "rejected", "void", "cancelled"]) {
      const billId = await createBill(t, true);
      await h.sql(`UPDATE vendor_bills SET status = $2 WHERE id = $1`, [billId, status]);
      const r = await postNote(t, billId);
      expect(r.status, `${status}: ${r.text}`).toBe(409);
      expect(r.body.code, status).toBe("DEBIT_NOTE_BILL_NOT_POSTED");
    }
    expect((await counts(t, null)).entries).toBe(0);
  });

  it("a linked note with no currency defaults to the bill's currency and is capped", async () => {
    const t = await tenant();
    const billId = await createBill(t, true, { currency: "USD", rate: "3.6725" });
    const first = await postNote(t, billId);
    expect(first.status, first.text).toBe(201);
    expect(first.body.currency).toBe("USD");
    const second = await postNote(t, billId);
    expect(second.status, second.text).toBe(409);
    expect(second.body.code).toBe("DEBIT_NOTE_EXCEEDS_BILL");
  });

  it("a linked note in another currency than its bill is refused with CURRENCY_MISMATCH", async () => {
    const t = await tenant();
    const billId = await createBill(t, true, { currency: "USD", rate: "3.6725" });
    const before = await counts(t, billId);
    const r = await postNote(t, billId, 800, "AED");
    expect(r.status, r.text).toBe(409);
    expect(r.body.code).toBe("CURRENCY_MISMATCH");
    expect(await counts(t, billId)).toEqual(before);
  });

  it("another company's bill is a 404 and a standalone note still posts", async () => {
    const t = await tenant();
    const other = await tenant();
    const foreignBill = await createBill(other, true);
    const r = await postNote(t, foreignBill);
    expect(r.status, r.text).toBe(404);
    const standalone = await postNote(t, null, 5000);
    expect(standalone.status, standalone.text).toBe(201);
    expect(standalone.body.bill_id ?? null).toBeNull();
  });

  it("concurrent: a double submit of the same over-half note books exactly one", async (ctx) => {
    if (!h.concurrencySupported) ctx.skip();
    const t = await tenant();
    for (let i = 0; i < 3; i++) {
      const billId = await createBill(t, true);
      const [a, b] = await Promise.all([postNote(t, billId), postNote(t, billId)]);
      const statuses = [a.status, b.status].sort();
      // Exactly one winner; the loser is the cap refusal. Anything else (500 from a deadlock,
      // two 201s) fails.
      expect(statuses, `${a.text} | ${b.text}`).toEqual([201, 409]);
      const loser = a.status === 409 ? a : b;
      expect(loser.body.code).toBe("DEBIT_NOTE_EXCEEDS_BILL");
      expect((await counts(t, billId)).notes).toBe(1);
    }
  });
});
