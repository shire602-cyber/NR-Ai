/**
 * T-475: a supplier credit note (e-invoice, AE lines) converted against a reverse-charge bill must
 * reduce the self-assessed VAT (Box 3 net, Box 10 VAT). Before the fix the AE lines carried
 * vat_rate 0, so the note reversed the consideration but left the self-assessed VAT untouched.
 * A mixed S + AE bill keeps refusing the conversion (DEBIT_NOTE_MIXED_BILL_VAT).
 * T-481: an AE note with no RC bill, and an S note against an RC bill, are refused (422).
 */
import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import {
  fixtureCompany,
  mixedStandardReverseChargeFixture,
  PINT_AE_FIXTURES,
} from "../fixtures/pint-ae/fixtures";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const SECRET = "inbound-test-secret-0123456789abcdef";
const BUYER_TRN = "100555666700003";

afterEach(() => {
  delete process.env.EINVOICE_INBOUND_WEBHOOK_SECRET;
});

type Fx = Pick<(typeof PINT_AE_FIXTURES)[number], "invoice" | "lines" | "customer" | "opts">;
const rcFixture = PINT_AE_FIXTURES.find((f) => f.name === "reverse charge")!;
const creditFixture = PINT_AE_FIXTURES.find((f) => f.name === "credit note")!;

async function deliver(t: Tenant, fx: Fx, id: string) {
  process.env.EINVOICE_INBOUND_WEBHOOK_SECRET = SECRET;
  const { generateEInvoiceXML } = await import("../../server/services/einvoice.service");
  const xml = generateEInvoiceXML(
    {
      ...fx.invoice,
      date: new Date("2026-08-20T09:30:00.000Z"),
      dueDate: fx.invoice.dueDate ? new Date("2026-09-19T00:00:00.000Z") : fx.invoice.dueDate,
      customerTrn: BUYER_TRN,
    } as typeof fx.invoice,
    fx.lines,
    fixtureCompany,
    { ...fx.customer, trn: BUYER_TRN, endpointId: BUYER_TRN.slice(0, 10) },
    fx.opts
  ).xml;
  const raw = Buffer.from(xml, "utf8");
  const ts = String(Math.floor(Date.now() / 1000));
  const mac = crypto
    .createHmac("sha256", SECRET)
    .update(`${ts}.${t.company.id}.`)
    .update(raw)
    .digest("hex");
  const res = await h.anon.post(`/api/webhooks/einvoice/${t.company.id}/inbound`, undefined, {
    raw,
    headers: {
      "Content-Type": "application/xml",
      "x-einvoice-timestamp": ts,
      "x-einvoice-signature": `sha256=${mac}`,
      "x-einvoice-message-id": id,
    },
  });
  expect([201, 202], res.text).toContain(res.status);
  return res.body as { id: string; status: string; billId?: string };
}

async function approvedBill(t: Tenant, fx: Fx, id: string) {
  const delivered = await deliver(t, fx, id);
  expect(delivered.status).toBe("bill_created");
  const billId = delivered.billId as string;
  const submitted = await t.as.post(`/api/bills/${billId}/submit`, {});
  expect(submitted.status, submitted.text).toBe(200);
  const approved = await t.as.post(`/api/bills/${billId}/approve`, {});
  expect(approved.status, approved.text).toBe(200);
  return billId;
}

/** A supplier credit note of 5,000.00 for one AE line (a UBL credit note carries positive amounts). */
function aeCreditNote(number: string, currency?: { code: string; rate: number }): Fx {
  const [aeLine] = rcFixture.lines;
  return {
    invoice: {
      ...creditFixture.invoice,
      number,
      reverseCharge: true,
      subtotal: -5000,
      vatAmount: 0,
      total: -5000,
      ...(currency ? { currency: currency.code, exchangeRate: currency.rate } : {}),
    },
    lines: [{ ...aeLine, description: "Gold bullion return", quantity: -1, unitPrice: 5000 }],
    customer: rcFixture.customer,
    opts: { ...creditFixture.opts, lineExtras: rcFixture.opts.lineExtras },
  };
}

async function vat201(t: Tenant) {
  const { computeVat201 } = await import("../../server/tax/vat-engine");
  const { boxesFils: b } = await computeVat201({
    companyId: t.company.id,
    from: "2026-07-01",
    to: "2026-09-30",
  });
  return {
    box3Amount: b.box3ReverseChargeAmount,
    box3Vat: b.box3ReverseChargeVat,
    box10Amount: b.box10ReverseChargeAmount,
    box10Vat: b.box10ReverseChargeVat,
    box9Amount: b.box9ExpensesAmount,
    box9Vat: b.box9ExpensesVat,
  };
}

describe("T-475 inbound AE supplier credit note", () => {
  it("reduces Box 3 and Box 10 when linked to an all-AE reverse-charge bill", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const billId = await approvedBill(t, rcFixture, "asp-t475-bill");
    const [bill] = await h.sql<{ rc: boolean }>(
      `SELECT reverse_charge AS rc FROM vendor_bills WHERE id = $1`,
      [billId]
    );
    expect(bill.rc).toBe(true);
    expect(await vat201(t)).toMatchObject({
      box3Amount: 2500000,
      box3Vat: 125000,
      box10Amount: 2500000,
      box10Vat: 125000,
    });

    const credit = await deliver(t, aeCreditNote("CN-T475-1"), "asp-t475-cn");
    expect(credit.status).toBe("received");
    const converted = await t.as.post(
      `/api/companies/${t.company.id}/bills/inbound/${credit.id}/vendor-credit`,
      { bill_id: billId }
    );
    expect(converted.status, converted.text).toBe(201);
    expect(converted.body.debitNote.vat_treatment).toBe("reverse_charge");
    expect(converted.body.debitNote.vat_amount).toBe("250.00");

    expect(await vat201(t)).toMatchObject({
      box3Amount: 2000000,
      box3Vat: 100000,
      box10Amount: 2000000,
      box10Vat: 100000,
    });

    // The RC VAT legs reverse: Dr A/P 5,000 / Dr Output VAT 250 / Cr expense 5,000 / Cr Input VAT 250.
    const legs = await h.sql<{ code: string; debit: string; credit: string }>(
      `SELECT a.code, ROUND(jl.debit*100)::text AS debit, ROUND(jl.credit*100)::text AS credit
         FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
        WHERE jl.entry_id = $1 ORDER BY a.code`,
      [converted.body.journalEntryId]
    );
    expect(legs).toHaveLength(4);
    expect(legs.filter((l) => l.code === "2010").map((l) => [l.debit, l.credit])).toEqual([
      ["500000", "0"],
    ]);
    const outputVat = legs.find((l) => l.debit === "25000");
    const inputVat = legs.find((l) => l.credit === "25000");
    expect(outputVat?.credit).toBe("0");
    expect(inputVat?.debit).toBe("0");
    expect(outputVat?.code).not.toBe(inputVat?.code);
    expect(legs.some((l) => l.credit === "500000")).toBe(true);
  });

  it("keeps refusing a conversion against a mixed S + AE bill", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const billId = await approvedBill(t, mixedStandardReverseChargeFixture, "asp-t475-mixed");
    const credit = await deliver(t, aeCreditNote("CN-T475-2"), "asp-t475-cn-mixed");
    const refused = await t.as.post(
      `/api/companies/${t.company.id}/bills/inbound/${credit.id}/vendor-credit`,
      { bill_id: billId }
    );
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe("DEBIT_NOTE_MIXED_BILL_VAT");
    // The inbound row was not claimed.
    const [row] = await h.sql<{ status: string; debit_note_id: string | null }>(
      `SELECT status, debit_note_id FROM einvoice_inbound_documents WHERE id = $1`,
      [credit.id]
    );
    expect(row).toEqual({ status: "received", debit_note_id: null });
  });

  it("refuses a stand-alone AE credit note (T-481): nothing self-assessed to reverse", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const credit = await deliver(t, aeCreditNote("CN-T475-3"), "asp-t475-cn-solo");
    const refused = await t.as.post(
      `/api/companies/${t.company.id}/bills/inbound/${credit.id}/vendor-credit`,
      {}
    );
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe("INBOUND_CREDIT_AE_NEEDS_RC_BILL");
    const [row] = await h.sql<{ status: string; debit_note_id: string | null }>(
      `SELECT status, debit_note_id FROM einvoice_inbound_documents WHERE id = $1`,
      [credit.id]
    );
    expect(row).toEqual({ status: "received", debit_note_id: null });
  });

  const base = (t: Tenant) => `/api/companies/${t.company.id}`;
  const convert = (t: Tenant, inboundId: string, billId: string) =>
    t.as.post(`${base(t)}/bills/inbound/${inboundId}/vendor-credit`, { bill_id: billId });

  async function apiBill(t: Tenant, body: Record<string, unknown>) {
    const b = await t.as.post(`${base(t)}/bills`, {
      // The credit-note fixtures' supplier: a linked bill must belong to the note's supplier.
      vendor_name: "Pearl Trading LLC",
      vendor_trn: "100123456700003",
      bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
      bill_date: "2026-08-15",
      due_date: "2026-09-30",
      ...body,
    });
    expect(b.status, b.text).toBe(200);
    const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
    expect(a.status, a.text).toBe(200);
    return b.body as { id: string; vat_amount: string };
  }

  /** Journal legs of a debit note, with the account's VAT role. */
  const legsOf = (entryId: string) =>
    h.sql<{ code: string; vat_type: string | null; debit: string; credit: string }>(
      `SELECT a.code, a.vat_type, ROUND(jl.debit*100)::text AS debit, ROUND(jl.credit*100)::text AS credit
         FROM journal_lines jl JOIN accounts a ON a.id = jl.account_id
        WHERE jl.entry_id = $1 ORDER BY a.code`,
      [entryId]
    );

  it("books VAT 0 for an AE note against an RC bill that self-assessed no VAT", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const bill = await apiBill(t, {
      reverse_charge: true,
      line_items: [{ description: "Gold", quantity: 1, unit_price: 5000, vat_rate: 0 }],
    });
    expect(Number(bill.vat_amount)).toBe(0);
    const before = await vat201(t);
    const credit = await deliver(t, aeCreditNote("CN-T475-4"), "asp-t475-cn-zero");
    const converted = await convert(t, credit.id, bill.id);
    expect(converted.status, converted.text).toBe(201);
    expect(converted.body.debitNote.vat_amount).toBe("0.00");
    expect(converted.body.debitNote.total_amount).toBe("5000.00");
    const legs = await legsOf(converted.body.journalEntryId);
    // Only A/P and the expense: no Output VAT / Input VAT leg against nothing.
    expect(legs.filter((l) => l.vat_type !== null)).toEqual([]);
    expect(legs.map((l) => l.code)).toContain("2010");
    expect(await vat201(t)).toEqual(before);
  });

  it("refuses an AE + Z note against an RC bill (422); no note, document stays received", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const billId = await approvedBill(t, rcFixture, "asp-t475-mixrc-bill");
    const [aeLine] = rcFixture.lines;
    const zero = { ...aeLine, description: "Zero-rated item", unitPrice: 100, quantity: -1 };
    const note = aeCreditNote("CN-T475-5");
    note.lines = [
      ...note.lines,
      { ...zero, vatSupplyType: "zero_rated", reverseCharge: false },
    ] as Fx["lines"];
    note.invoice = {
      ...note.invoice,
      reverseCharge: false,
      subtotal: -5100,
      total: -5100,
    } as Fx["invoice"];
    note.opts = { ...note.opts, lineExtras: [note.opts.lineExtras![0], {}] };
    const credit = await deliver(t, note, "asp-t475-cn-mixrc");
    expect(credit.status).toBe("received");
    const refused = await convert(t, credit.id, billId);
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe("INBOUND_CREDIT_MIXED_RC_LINES");
    const [n] = await h.sql<{ n: string }>(
      `SELECT count(*)::text n FROM vendor_debit_notes WHERE company_id = $1`,
      [t.company.id]
    );
    expect(n.n).toBe("0");
    const [row] = await h.sql<{ status: string; debit_note_id: string | null }>(
      `SELECT status, debit_note_id FROM einvoice_inbound_documents WHERE id = $1`,
      [credit.id]
    );
    expect(row).toEqual({ status: "received", debit_note_id: null });
  });

  it("reduces Box 3/10 for line-level RC (header false, RC + zero-rated lines)", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const bill = await apiBill(t, {
      reverse_charge: false,
      line_items: [
        {
          description: "Gold",
          quantity: 1,
          unit_price: 25000,
          vat_rate: 5,
          vat_supply_type: "reverse_charge",
        },
        {
          description: "Zero item",
          quantity: 1,
          unit_price: 300,
          vat_rate: 0,
          vat_supply_type: "zero_rated",
        },
      ],
    });
    const [hdr] = await h.sql<{ rc: boolean }>(
      `SELECT COALESCE(reverse_charge,false) AS rc FROM vendor_bills WHERE id = $1`,
      [bill.id]
    );
    expect(hdr.rc).toBe(false);
    const before = await vat201(t);
    expect(before.box3Vat).toBe(125000);
    const credit = await deliver(t, aeCreditNote("CN-T475-6"), "asp-t475-cn-line");
    const converted = await convert(t, credit.id, bill.id);
    expect(converted.status, converted.text).toBe(201);
    expect(converted.body.debitNote.vat_amount).toBe("250.00");
    const after = await vat201(t);
    expect(after).toMatchObject({
      box3Amount: before.box3Amount - 500000,
      box3Vat: before.box3Vat - 25000,
      box10Amount: before.box10Amount - 500000,
      box10Vat: before.box10Vat - 25000,
      box9Amount: before.box9Amount,
      box9Vat: before.box9Vat,
    });
    const legs = await legsOf(converted.body.journalEntryId);
    expect(legs.filter((l) => l.vat_type === "output").map((l) => l.debit)).toEqual(["25000"]);
    expect(legs.filter((l) => l.vat_type === "input").map((l) => l.credit)).toEqual(["25000"]);
  });

  const noDebitNotes = async (t: Tenant) => {
    const [n] = await h.sql<{ n: string }>(
      `SELECT count(*)::text n FROM vendor_debit_notes WHERE company_id = $1`,
      [t.company.id]
    );
    expect(n.n).toBe("0");
  };

  it("refuses an AE note against a bill that is not reverse charge (T-481)", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const bill = await apiBill(t, {
      line_items: [{ description: "Gold", quantity: 1, unit_price: 5000, vat_rate: 5 }],
    });
    const before = await vat201(t);
    const credit = await deliver(t, aeCreditNote("CN-T481-1"), "asp-t481-cn-std");
    const refused = await convert(t, credit.id, bill.id);
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe("INBOUND_CREDIT_AE_NEEDS_RC_BILL");
    await noDebitNotes(t);
    expect(await vat201(t)).toEqual(before);
    const [row] = await h.sql<{ status: string }>(
      `SELECT status FROM einvoice_inbound_documents WHERE id = $1`,
      [credit.id]
    );
    expect(row.status).toBe("received");
  });

  /** A supplier credit note for one standard-rated line: 500.00 + 25.00 VAT = 525.00 payable. */
  const sCreditNote = (number: string): Fx => ({
    invoice: { ...creditFixture.invoice, number },
    lines: creditFixture.lines,
    customer: creditFixture.customer,
    opts: creditFixture.opts,
  });

  it("refuses a standard-rated note against an RC bill; the same note books to its payable on a standard bill (T-481)", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const rcBillId = await approvedBill(t, rcFixture, "asp-t481-rc-bill");
    const credit = await deliver(t, sCreditNote("CN-T481-2"), "asp-t481-cn-s");
    const refused = await convert(t, credit.id, rcBillId);
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe("INBOUND_CREDIT_NON_RC_AGAINST_RC_BILL");
    await noDebitNotes(t);
    const [row] = await h.sql<{ status: string; debit_note_id: string | null }>(
      `SELECT status, debit_note_id FROM einvoice_inbound_documents WHERE id = $1`,
      [credit.id]
    );
    expect(row).toEqual({ status: "received", debit_note_id: null });

    // The refusal did not claim the document: on a standard bill it books to the XML payable.
    const stdBill = await apiBill(t, {
      line_items: [{ description: "Consulting", quantity: 1, unit_price: 1000, vat_rate: 5 }],
    });
    const ok = await convert(t, credit.id, stdBill.id);
    expect(ok.status, ok.text).toBe(201);
    expect(ok.body.debitNote.vat_amount).toBe("25.00");
    expect(ok.body.debitNote.total_amount).toBe("525.00");
  });

  it("answers 404 for an unknown linked bill, not the AE refusal (T-481)", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const credit = await deliver(t, aeCreditNote("CN-T481-3"), "asp-t481-cn-nobill");
    const res = await convert(t, credit.id, crypto.randomUUID());
    expect(res.status, res.text).toBe(404);
    expect(res.body.code).toBe("BILL_NOT_FOUND");
  });

  // The credit-note fixture's BillingReference names INV-2027-0001; its supplier TRN is below.
  const SUPPLIER_TRN = "100123456700003";
  const REFERENCED = "INV-2027-0001";
  async function supplierVendor(t: Tenant, name: string, trn: string) {
    const [v] = await h.sql<{ id: string }>(
      `INSERT INTO vendors (company_id, name, trn) VALUES ($1, $2, $3) RETURNING id`,
      [t.company.id, name, trn]
    );
    return v.id;
  }
  const rcBillBody = (vendorId: string) => ({
    vendor_id: vendorId,
    vendor_name: "Pearl Trading LLC",
    bill_number: REFERENCED,
    reverse_charge: true,
    line_items: [
      {
        description: "Gold",
        quantity: 1,
        unit_price: 25000,
        vat_rate: 5,
        vat_supply_type: "reverse_charge",
      },
    ],
  });
  const convertAuto = (t: Tenant, inboundId: string) =>
    t.as.post(`${base(t)}/bills/inbound/${inboundId}/vendor-credit`, {});

  it("links the one bill named by the note's BillingReference and applies its RC rules (T-481)", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const vendorId = await supplierVendor(t, "Pearl Trading LLC", SUPPLIER_TRN);
    const bill = await apiBill(t, rcBillBody(vendorId));
    const before = await vat201(t);
    const credit = await deliver(t, aeCreditNote("CN-T481-A1"), "asp-t481-auto");
    const converted = await convertAuto(t, credit.id);
    expect(converted.status, converted.text).toBe(201);
    expect(converted.body.debitNote.bill_id).toBe(bill.id);
    expect(converted.body.debitNote.vat_amount).toBe("250.00");
    const after = await vat201(t);
    expect(before.box3Vat - after.box3Vat).toBe(25000);
    expect(before.box10Vat - after.box10Vat).toBe(25000);
  });

  it("does not auto-link when no bill matches, the supplier differs or the match is ambiguous (T-481)", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    // No bill with that number at all.
    const none = await deliver(t, aeCreditNote("CN-T481-A2"), "asp-t481-auto-none");
    const r1 = await convertAuto(t, none.id);
    expect(r1.status, r1.text).toBe(422);
    expect(r1.body.code).toBe("INBOUND_CREDIT_AE_NEEDS_RC_BILL");

    // Same number, a different supplier TRN.
    const other = await supplierVendor(t, "Someone Else LLC", "100999999900003");
    await apiBill(t, { ...rcBillBody(other), vendor_name: "Someone Else LLC" });
    const r2 = await convertAuto(t, none.id);
    expect(r2.status, r2.text).toBe(422);
    expect(r2.body.code).toBe("INBOUND_CREDIT_AE_NEEDS_RC_BILL");

    // Two bills with that number for the right supplier: ambiguous, so nothing is linked.
    const vendorId = await supplierVendor(t, "Pearl Trading LLC", SUPPLIER_TRN);
    await apiBill(t, rcBillBody(vendorId));
    await apiBill(t, rcBillBody(vendorId));
    const r3 = await convertAuto(t, none.id);
    expect(r3.status, r3.text).toBe(422);
    expect(r3.body.code).toBe("INBOUND_CREDIT_AE_NEEDS_RC_BILL");
    await noDebitNotes(t);
  });

  it("refuses a zero-rated note against an RC bill: only AE lines fit (T-481)", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const billId = await approvedBill(t, rcFixture, "asp-t481-z-bill");
    const [aeLine] = rcFixture.lines;
    const note = aeCreditNote("CN-T481-Z");
    note.lines = [
      {
        ...aeLine,
        description: "Zero-rated item",
        unitPrice: 100,
        quantity: -1,
        vatSupplyType: "zero_rated",
        reverseCharge: false,
      },
    ] as Fx["lines"];
    note.invoice = {
      ...note.invoice,
      reverseCharge: false,
      subtotal: -100,
      total: -100,
    } as Fx["invoice"];
    note.opts = { ...note.opts, lineExtras: [{}] };
    const credit = await deliver(t, note, "asp-t481-z-cn");
    const refused = await convert(t, credit.id, billId);
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe("INBOUND_CREDIT_NON_RC_AGAINST_RC_BILL");
    await noDebitNotes(t);
  });

  it("refuses a standard-rated note against an import bill (T-481)", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const bill = await apiBill(t, {
      line_items: [{ description: "Goods", quantity: 1, unit_price: 1000, vat_rate: 5 }],
    });
    await h.sql(`UPDATE vendor_bills SET is_import = true WHERE id = $1`, [bill.id]);
    const credit = await deliver(t, sCreditNote("CN-T481-I"), "asp-t481-import-cn");
    const refused = await convert(t, credit.id, bill.id);
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe("INBOUND_CREDIT_STANDARD_AGAINST_IMPORT_BILL");
    await noDebitNotes(t);
  });

  it("answers another tenant's bill id exactly like an unknown id (T-481)", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const other = await h.createTenant({ companyColumns: { trn_vat_number: "100777888800003" } });
    const foreign = await apiBill(other, {
      line_items: [{ description: "Gold", quantity: 1, unit_price: 5000, vat_rate: 5 }],
    });
    const credit = await deliver(t, aeCreditNote("CN-T481-X"), "asp-t481-xtenant");
    const crossTenant = await convert(t, credit.id, foreign.id);
    const unknown = await convert(t, credit.id, crypto.randomUUID());
    expect(crossTenant.status, crossTenant.text).toBe(404);
    expect(crossTenant.body.code).toBe("BILL_NOT_FOUND");
    expect(unknown.status).toBe(404);
    // Identical apart from the per-request id.
    const { requestId: _a, ...crossBody } = crossTenant.body;
    const { requestId: _b, ...unknownBody } = unknown.body;
    expect(crossBody).toEqual(unknownBody);
  });

  it("auto-links a bill with no vendor-master row through the TRN on the bill (T-481)", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const bill = await apiBill(t, {
      ...rcBillBody(undefined as unknown as string),
      vendor_id: null,
      vendor_trn: SUPPLIER_TRN,
    });
    const [row] = await h.sql<{ vendor_id: string | null; vendor_trn: string | null }>(
      `SELECT vendor_id, vendor_trn FROM vendor_bills WHERE id = $1`,
      [bill.id]
    );
    expect(row.vendor_trn).toBe(SUPPLIER_TRN);
    const credit = await deliver(t, aeCreditNote("CN-T481-B1"), "asp-t481-nomaster");
    const converted = await convertAuto(t, credit.id);
    expect(converted.status, converted.text).toBe(201);
    expect(converted.body.debitNote.bill_id).toBe(bill.id);
    expect(converted.body.billNumber).toBe(REFERENCED);
  });

  it("does not match by name when the bill carries a different TRN (T-481)", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    await apiBill(t, {
      ...rcBillBody(undefined as unknown as string),
      vendor_id: null,
      vendor_trn: "100999999900003",
    });
    const credit = await deliver(t, aeCreditNote("CN-T481-B2"), "asp-t481-trn-differs");
    const refused = await convertAuto(t, credit.id);
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe("INBOUND_CREDIT_AE_NEEDS_RC_BILL");
  });

  it("refuses a same-tenant bill from a different supplier, explicit link (T-481)", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const bill = await apiBill(t, {
      ...rcBillBody(undefined as unknown as string),
      vendor_id: null,
      vendor_name: "Another Supplier LLC",
      vendor_trn: "100999999900003",
      bill_number: "OTHER-1",
    });
    const credit = await deliver(t, aeCreditNote("CN-T481-P"), "asp-t481-party");
    const refused = await convert(t, credit.id, bill.id);
    expect(refused.status, refused.text).toBe(409);
    expect(refused.body.code).toBe("CREDIT_PARTY_MISMATCH");
    await noDebitNotes(t);
    // Same name, different TRN on both sides is a mismatch too (TRN decides when both have one).
    const lookalike = await apiBill(t, {
      ...rcBillBody(undefined as unknown as string),
      vendor_id: null,
      vendor_trn: "100888888800003",
      bill_number: "OTHER-2",
    });
    const refused2 = await convert(t, credit.id, lookalike.id);
    expect(refused2.status, refused2.text).toBe(409);
    expect(refused2.body.code).toBe("CREDIT_PARTY_MISMATCH");
    await noDebitNotes(t);
  });

  it("explicit bill_id null records stand-alone and skips the auto-link (T-481)", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const vendorId = await supplierVendor(t, "Pearl Trading LLC", SUPPLIER_TRN);
    const bill = await apiBill(t, rcBillBody(vendorId));
    // An S note naming that RC bill: auto-link picks it and is refused; "no bill" records it.
    const credit = await deliver(t, sCreditNote("CN-T481-N"), "asp-t481-none-s");
    const auto = await convertAuto(t, credit.id);
    expect(auto.status, auto.text).toBe(422);
    expect(auto.body.code).toBe("INBOUND_CREDIT_NON_RC_AGAINST_RC_BILL");
    const alone = await t.as.post(`${base(t)}/bills/inbound/${credit.id}/vendor-credit`, {
      bill_id: null,
    });
    expect(alone.status, alone.text).toBe(201);
    expect(alone.body.debitNote.bill_id ?? null).toBeNull();
    expect(alone.body.billId).toBeNull();
    expect(alone.body.debitNote.total_amount).toBe("525.00");
    expect(bill.id).toBeTruthy();
    // An AE note is never valid stand-alone.
    const ae = await deliver(t, aeCreditNote("CN-T481-N2"), "asp-t481-none-ae");
    const refused = await t.as.post(`${base(t)}/bills/inbound/${ae.id}/vendor-credit`, {
      bill_id: null,
    });
    expect(refused.status, refused.text).toBe(422);
    expect(refused.body.code).toBe("INBOUND_CREDIT_AE_NEEDS_RC_BILL");
  });

  it("reduces Box 3/10 in AED fils at the note rate for a USD RC bill and USD AE note", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const bill = await apiBill(t, {
      currency: "USD",
      exchange_rate: "3.6725",
      reverse_charge: true,
      line_items: [
        {
          description: "Gold",
          quantity: 1,
          unit_price: 25000,
          vat_rate: 5,
          vat_supply_type: "reverse_charge",
        },
      ],
    });
    const before = await vat201(t);
    expect(before.box3Vat).toBeGreaterThan(0);
    const credit = await deliver(
      t,
      aeCreditNote("CN-T475-7", { code: "USD", rate: 3.6725 }),
      "asp-t475-cn-usd"
    );
    const converted = await convert(t, credit.id, bill.id);
    expect(converted.status, converted.text).toBe(201);
    expect(converted.body.debitNote.currency).toBe("USD");
    // USD 5,000 at 3.6725 = AED 18,362.50; 5% = AED 918.125 -> 91,813 fils (half-up)
    const after = await vat201(t);
    expect(before.box3Amount - after.box3Amount).toBe(1836250);
    expect(before.box3Vat - after.box3Vat).toBe(91813);
    expect(before.box10Amount - after.box10Amount).toBe(1836250);
    expect(before.box10Vat - after.box10Vat).toBe(91813);
    expect(after.box9Amount).toBe(before.box9Amount);
    expect(after.box9Vat).toBe(before.box9Vat);
    const legs = await legsOf(converted.body.journalEntryId);
    expect(legs.filter((l) => l.vat_type === "output").map((l) => l.debit)).toEqual(["91813"]);
    expect(legs.filter((l) => l.vat_type === "input").map((l) => l.credit)).toEqual(["91813"]);
  });
});
