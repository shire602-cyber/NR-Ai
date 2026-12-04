/**
 * T-475: a supplier credit note (e-invoice, AE lines) converted against a reverse-charge bill must
 * reduce the self-assessed VAT (Box 3 net, Box 10 VAT). Before the fix the AE lines carried
 * vat_rate 0, so the note reversed the consideration but left the self-assessed VAT untouched.
 * A mixed S + AE bill keeps refusing the conversion (DEBIT_NOTE_MIXED_BILL_VAT).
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
    { ...fx.invoice, customerTrn: BUYER_TRN } as typeof fx.invoice,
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
function aeCreditNote(number: string): Fx {
  const [aeLine] = rcFixture.lines;
  return {
    invoice: {
      ...creditFixture.invoice,
      number,
      reverseCharge: true,
      subtotal: -5000,
      vatAmount: 0,
      total: -5000,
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
    from: "2027-01-01",
    to: "2027-03-31",
  });
  return {
    box3Amount: b.box3ReverseChargeAmount,
    box3Vat: b.box3ReverseChargeVat,
    box10Amount: b.box10ReverseChargeAmount,
    box10Vat: b.box10ReverseChargeVat,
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
    expect(await vat201(t)).toEqual({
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

    expect(await vat201(t)).toEqual({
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

  it("books a stand-alone AE credit note with no VAT (no bill to take the treatment from)", async () => {
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
    const credit = await deliver(t, aeCreditNote("CN-T475-3"), "asp-t475-cn-solo");
    const converted = await t.as.post(
      `/api/companies/${t.company.id}/bills/inbound/${credit.id}/vendor-credit`,
      {}
    );
    expect(converted.status, converted.text).toBe(201);
    expect(converted.body.debitNote.vat_amount).toBe("0.00");
    expect(converted.body.debitNote.total_amount).toBe("5000.00");
  });
});
