/**
 * T-341: a vendor prepayment settles only the same vendor's bill (409 CREDIT_PARTY_MISMATCH before
 * any write); an overpayment credit with no party falls back to its invoice's customer; and a
 * one-sided id with a differing name no longer matches.
 */
import { describe, expect, it } from "vitest";
import { partiesMatch } from "../../server/services/credit-party";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const date = "2026-01-20";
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

describe("T-341 partiesMatch hardening", () => {
  it("refuses a one-sided id against a blank name, keeps the legacy no-party rule", () => {
    expect(partiesMatch({ id: "x", name: "Acme" }, { id: null, name: "" })).toBe(true);
    expect(partiesMatch({ id: "x", name: "" }, { id: null, name: "Acme" })).toBe(false);
    expect(partiesMatch({ id: "x", name: "Acme" }, { id: null, name: " ACME " })).toBe(true);
    expect(partiesMatch({ id: "x", name: "Acme" }, { id: null, name: "Beta" })).toBe(false);
    expect(partiesMatch({ id: null, name: "" }, { id: "x", name: "Acme" })).toBe(true);
    expect(partiesMatch({ id: "x" }, { id: "y" })).toBe(false);
  });
});

describe("T-341 vendor prepayment party match", () => {
  async function bill(t: Tenant, vendorName: string, trn: string): Promise<string> {
    // The bill carries a vendor_id only when the vendor master row exists (matched by TRN).
    const v = await t.as.post(`${base(t)}/vendors`, { name: vendorName, trn });
    expect(v.status, v.text).toBeLessThan(300);
    const b = await t.as.post(`${base(t)}/bills`, {
      vendor_name: vendorName,
      vendor_trn: trn,
      bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
      bill_date: date,
      due_date: "2026-12-31",
      line_items: [{ description: "Supplies", quantity: 1, unit_price: 100, vat_rate: 5 }],
    });
    expect(b.status, b.text).toBe(200);
    const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
    expect(a.status, a.text).toBe(200);
    return b.body.id;
  }

  async function vendorId(billId: string): Promise<string> {
    const [row] = await h.sql<{ vendor_id: string }>(
      `SELECT vendor_id FROM vendor_bills WHERE id = $1`,
      [billId]
    );
    expect(row.vendor_id).toBeTruthy();
    return row.vendor_id;
  }

  async function prepayment(t: Tenant, vId: string | null, name: string): Promise<string> {
    const cash = await accountByCode(t, "1010");
    const rows = await h.sql<{ id: string }>(
      `INSERT INTO vendor_prepayments (company_id, vendor_id, vendor_name, payment_date, currency,
          exchange_rate, amount, payment_account_id)
       VALUES ($1,$2,$3,$4,'AED',1,50,$5) RETURNING id`,
      [t.company.id, vId, name, date, cash.id]
    );
    return rows[0].id;
  }

  async function state(t: Tenant, preId: string, billId: string) {
    const [p] = await h.sql<{ amount_applied: string }>(
      `SELECT amount_applied FROM vendor_prepayments WHERE id = $1`,
      [preId]
    );
    const [bp] = await h.sql<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM bill_payments WHERE bill_id = $1`,
      [billId]
    );
    const [j] = await h.sql<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM journal_entries WHERE company_id = $1`,
      [t.company.id]
    );
    return { applied: Number(p.amount_applied), payments: bp.n, entries: j.n };
  }

  const apply = (t: Tenant, preId: string, billId: string) =>
    t.as.post(`${base(t)}/vendor-prepayments/${preId}/apply`, {
      bill_id: billId,
      amount: 20,
      date,
    });

  it("applies a prepayment to its own vendor's bill and refuses another vendor's", async () => {
    const t = await tenant();
    const a = await bill(t, "Supplier A", "100222333400003");
    const b = await bill(t, "Supplier B", "100333444500003");
    const pre = await prepayment(t, await vendorId(a), "Supplier A");
    const before = await state(t, pre, b);
    const bad = await apply(t, pre, b);
    expect(bad.status, bad.text).toBe(409);
    expect(bad.body.code).toBe("CREDIT_PARTY_MISMATCH");
    expect(await state(t, pre, b)).toEqual(before);
    const ok = await apply(t, pre, a);
    expect(ok.status, ok.text).toBe(200);
    expect((await state(t, pre, a)).applied).toBe(20);
  });

  it("with one side id-only and the other name-only, the same name matches and another is refused", async () => {
    const t = await tenant();
    const a = await bill(t, "Supplier A", "100222333400003");
    const b = await bill(t, "Supplier B", "100333444500003");
    const nameOnly = await prepayment(t, null, "  supplier a ");
    const bad = await apply(t, nameOnly, b);
    expect(bad.status, bad.text).toBe(409);
    expect(bad.body.code).toBe("CREDIT_PARTY_MISMATCH");
    const ok = await apply(t, nameOnly, a);
    expect(ok.status, ok.text).toBe(200);
  });
});

describe("T-341 overpayment credit falls back to its invoice's customer", () => {
  async function invoice(t: Tenant, customerName: string): Promise<string> {
    const draft = await t.as.post(`${base(t)}/invoices`, {
      customerName,
      date,
      placeOfSupplyEmirate: "dubai",
      lines: [{ description: "Services", quantity: 1, unitPrice: 100, vatRate: 5 }],
    });
    expect(draft.status, draft.text).toBe(200);
    const issued = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
    expect(issued.status, issued.text).toBe(200);
    return draft.body.id;
  }

  it("refuses a party-less overpayment credit on another customer's invoice, allows the original's", async () => {
    const t = await tenant();
    const acme = await invoice(t, "Acme");
    const beta = await invoice(t, "Beta");
    const liability = await accountByCode(t, "2055");
    const rows = await h.sql<{ id: string }>(
      `INSERT INTO customer_credits (company_id, contact_id, customer_name, source_type, source_id,
          invoice_id, currency, exchange_rate, liability_account_id, amount, remaining, status)
       VALUES ($1, NULL, '', 'overpayment', gen_random_uuid(), $2, 'AED', 1, $3, 50, 50, 'open')
       RETURNING id`,
      [t.company.id, acme, liability.id]
    );
    const creditId = rows[0].id;
    const apply = (invoiceId: string) =>
      t.as.post(`${base(t)}/customer-credits/${creditId}/apply`, {
        invoiceId,
        amount: 20,
        date,
      });
    const bad = await apply(beta);
    expect(bad.status, bad.text).toBe(409);
    expect(bad.body.code).toBe("CREDIT_PARTY_MISMATCH");
    const ok = await apply(acme);
    expect(ok.status, ok.text).toBe(201);
  });
});
