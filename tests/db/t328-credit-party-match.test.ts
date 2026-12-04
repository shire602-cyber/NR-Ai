/**
 * T-328: a customer credit settles only the same customer's invoice and a vendor debit note only
 * the same vendor's bill. A mismatch is a 409 CREDIT_PARTY_MISMATCH raised before any write. A
 * legacy credit with no party at all (no contact, blank name) stays applicable.
 */
import { describe, expect, it } from "vitest";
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

async function invoice(t: Tenant, customerName: string, contactId?: string): Promise<string> {
  const draft = await t.as.post(`${base(t)}/invoices`, {
    customerName,
    ...(contactId ? { contactId } : {}),
    date,
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Services", quantity: 1, unitPrice: 100, vatRate: 5 }],
  });
  expect(draft.status, draft.text).toBe(200);
  const issued = await t.as.patch(`/api/invoices/${draft.body.id}/status`, { status: "sent" });
  expect(issued.status, issued.text).toBe(200);
  return draft.body.id;
}

async function contact(t: Tenant, name: string): Promise<string> {
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO customer_contacts (company_id, name) VALUES ($1, $2) RETURNING id`,
    [t.company.id, name]
  );
  return rows[0].id;
}

async function credit(
  t: Tenant,
  opts: {
    name: string;
    contactId?: string | null;
    sourceType?: string;
    invoiceId?: string | null;
  }
): Promise<string> {
  const liability = await accountByCode(t, "2055");
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO customer_credits (company_id, contact_id, customer_name, source_type, source_id,
        invoice_id, currency, exchange_rate, liability_account_id, amount, remaining, status)
     VALUES ($1, $2, $3, $4, gen_random_uuid(), $5, 'AED', 1, $6, 50, 50, 'open') RETURNING id`,
    [
      t.company.id,
      opts.contactId ?? null,
      opts.name,
      opts.sourceType ?? "overpayment",
      opts.invoiceId ?? null,
      liability.id,
    ]
  );
  return rows[0].id;
}

async function creditState(t: Tenant, creditId: string) {
  const [c] = await h.sql<{ remaining: string; status: string }>(
    `SELECT remaining, status FROM customer_credits WHERE id = $1`,
    [creditId]
  );
  const [a] = await h.sql<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM customer_credit_allocations WHERE credit_id = $1`,
    [creditId]
  );
  const [j] = await h.sql<{ n: string }>(
    `SELECT COUNT(*)::int AS n FROM journal_entries WHERE company_id = $1`,
    [t.company.id]
  );
  return {
    remaining: Number(c.remaining),
    status: c.status,
    allocations: Number(a.n),
    entries: j.n,
  };
}

const applyCredit = (t: Tenant, creditId: string, invoiceId: string) =>
  t.as.post(`${base(t)}/customer-credits/${creditId}/apply`, { invoiceId, amount: 20, date });

async function expectRefused(t: Tenant, creditId: string, invoiceId: string): Promise<void> {
  const before = await creditState(t, creditId);
  const res = await applyCredit(t, creditId, invoiceId);
  expect(res.status, res.text).toBe(409);
  expect(res.body.code).toBe("CREDIT_PARTY_MISMATCH");
  expect(await creditState(t, creditId)).toEqual(before);
}

describe("T-328 customer credit party match", () => {
  it("applies a credit to the same customer's invoice and refuses another customer's", async () => {
    const t = await tenant();
    const acme = await invoice(t, "Acme");
    const beta = await invoice(t, "Beta");
    const c = await credit(t, { name: "Acme" });
    await expectRefused(t, c, beta);
    const ok = await applyCredit(t, c, acme);
    expect(ok.status, ok.text).toBe(201);
    expect((await creditState(t, c)).remaining).toBe(30);
  });

  it("matches the same name with different case and spacing, and refuses a different contact id", async () => {
    const t = await tenant();
    const sameName = await invoice(t, "  ACME  ");
    const c = await credit(t, { name: "Acme" });
    const ok = await applyCredit(t, c, sameName);
    expect(ok.status, ok.text).toBe(201);

    // Two contacts that share a display name are still two customers when both carry an id.
    const c1 = await contact(t, "Twin Co");
    const c2 = await contact(t, "Twin Co");
    const inv = await invoice(t, "Twin Co", c2);
    const cr = await credit(t, { name: "Twin Co", contactId: c1 });
    await expectRefused(t, cr, inv);
    const own = await invoice(t, "Twin Co", c1);
    const ok2 = await applyCredit(t, cr, own);
    expect(ok2.status, ok2.text).toBe(201);
  });

  it("falls back to the original invoice's customer for a credit-note credit with no party", async () => {
    const t = await tenant();
    const acme = await invoice(t, "Acme");
    const beta = await invoice(t, "Beta");
    const c = await credit(t, { name: "", sourceType: "credit_note", invoiceId: acme });
    await expectRefused(t, c, beta);
    const ok = await applyCredit(t, c, acme);
    expect(ok.status, ok.text).toBe(201);
  });

  it("still applies a legacy credit that has no party at all", async () => {
    const t = await tenant();
    const beta = await invoice(t, "Beta");
    const c = await credit(t, { name: "" });
    const ok = await applyCredit(t, c, beta);
    expect(ok.status, ok.text).toBe(201);
  });
});

describe("T-328 vendor debit note party match", () => {
  async function bill(
    t: Tenant,
    vendorName: string,
    trn: string
  ): Promise<{ id: string; vendorId: string }> {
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
    const [row] = await h.sql<{ vendor_id: string }>(
      `SELECT vendor_id FROM vendor_bills WHERE id = $1`,
      [b.body.id]
    );
    expect(row.vendor_id).toBeTruthy();
    return { id: b.body.id, vendorId: row.vendor_id };
  }

  async function debitNote(t: Tenant, vendorId: string | null, vendorName: string) {
    const expense = await accountByCode(t, "5060");
    const rows = await h.sql<{ id: string }>(
      `INSERT INTO vendor_debit_notes (company_id, vendor_id, vendor_name, debit_note_number,
          note_date, currency, exchange_rate, subtotal, vat_amount, total_amount, status, account_id)
       VALUES ($1,$2,$3,$4,$5,'AED',1,50,0,50,'open',$6) RETURNING id`,
      [
        t.company.id,
        vendorId,
        vendorName,
        `DN-${Math.random().toString(36).slice(2, 8)}`,
        date,
        expense.id,
      ]
    );
    return rows[0].id;
  }

  async function noteState(t: Tenant, noteId: string, billId: string) {
    const [n] = await h.sql<{ amount_applied: string; status: string }>(
      `SELECT amount_applied, status FROM vendor_debit_notes WHERE id = $1`,
      [noteId]
    );
    const [p] = await h.sql<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM bill_payments WHERE bill_id = $1`,
      [billId]
    );
    const [j] = await h.sql<{ n: number }>(
      `SELECT COUNT(*)::int AS n FROM journal_entries WHERE company_id = $1`,
      [t.company.id]
    );
    return { applied: Number(n.amount_applied), status: n.status, payments: p.n, entries: j.n };
  }

  const applyNote = (t: Tenant, noteId: string, billId: string) =>
    t.as.post(`${base(t)}/debit-notes/${noteId}/apply`, { bill_id: billId, amount: 20, date });

  it("applies a debit note to its own vendor's bill and refuses another vendor's", async () => {
    const t = await tenant();
    const a = await bill(t, "Supplier A", "100222333400003");
    const b = await bill(t, "Supplier B", "100333444500003");
    const note = await debitNote(t, a.vendorId, "Supplier A");
    const before = await noteState(t, note, b.id);
    const bad = await applyNote(t, note, b.id);
    expect(bad.status, bad.text).toBe(409);
    expect(bad.body.code).toBe("CREDIT_PARTY_MISMATCH");
    expect(await noteState(t, note, b.id)).toEqual(before);
    const ok = await applyNote(t, note, a.id);
    expect(ok.status, ok.text).toBe(200);
  });

  it("matches a vendor by trimmed lower-case name when the note has no vendor id", async () => {
    const t = await tenant();
    const a = await bill(t, "Supplier A", "100222333400003");
    const note = await debitNote(t, null, "  supplier a ");
    const ok = await applyNote(t, note, a.id);
    expect(ok.status, ok.text).toBe(200);
  });
});
