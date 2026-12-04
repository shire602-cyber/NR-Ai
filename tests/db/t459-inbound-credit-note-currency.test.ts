/**
 * T-459: pins what happens when an inbound e-invoice supplier credit note is converted against a
 * bill in another currency (USD bill, EUR credit note) through
 * POST /api/companies/:companyId/bills/inbound/:inboundId/vendor-credit.
 *
 * Pinned CURRENT behaviour: createVendorCreditFromInbound passes the credit note's own currency
 * (parsed.currency) to createDebitNote and the route's bill_id links it to the bill. Nothing
 * defaults the note to the bill's currency or refuses the mismatch (T-452 / PR #765 had not
 * landed on the base branch when this was written), so the debit note is created in EUR against
 * a USD bill. This is a finding, not a desired outcome: when T-452 lands, this test is expected
 * to fail and must be updated to the new contract (409 CURRENCY_MISMATCH or bill-currency note).
 */
import crypto from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import { PINT_AE_FIXTURES, fixtureCompany, type PintAeFixture } from "../fixtures/pint-ae/fixtures";

const h = useHarness();
const SECRET = "inbound-test-secret-0123456789abcdef";
const SUPPLIER_TRN = "100222333400003";
const BUYER_TRN = "100555666700003";

type Generate = typeof import("../../server/services/einvoice.service").generateEInvoiceXML;
let generateEInvoiceXML: Generate;
beforeAll(async () => {
  ({ generateEInvoiceXML } = await import("../../server/services/einvoice.service"));
});
afterEach(() => {
  delete process.env.EINVOICE_INBOUND_WEBHOOK_SECRET;
});

function sign(raw: Buffer, ts: string, companyId: string): string {
  const mac = crypto
    .createHmac("sha256", SECRET)
    .update(`${ts}.${companyId}.`)
    .update(raw)
    .digest("hex");
  return `sha256=${mac}`;
}

async function setup() {
  process.env.EINVOICE_INBOUND_WEBHOOK_SECRET = SECRET;
  const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
  const bill = await t.as.post(`/api/companies/${t.company.id}/bills`, {
    vendor_name: "Acme Hosting LLC",
    vendor_trn: SUPPLIER_TRN,
    bill_number: `B-${Math.random().toString(36).slice(2, 8)}`,
    bill_date: "2026-08-15",
    currency: "USD",
    exchange_rate: "3.67",
    line_items: [{ description: "Hosting", quantity: 1, unit_price: 1000, vat_rate: 5 }],
  });
  expect(bill.status, bill.text).toBe(200);
  const approved = await t.as.post(`/api/bills/${bill.body.id}/approve`, {});
  expect(approved.status, approved.text).toBe(200);

  const f = PINT_AE_FIXTURES.find((x) => x.name === "credit note") as PintAeFixture;
  const customer = { ...f.customer, trn: BUYER_TRN, endpointId: BUYER_TRN.slice(0, 10) };
  const { xml } = generateEInvoiceXML(
    { ...f.invoice, currency: "EUR", exchangeRate: 4 },
    f.lines,
    fixtureCompany,
    customer,
    f.opts
  );
  const ts = String(Math.floor(Date.now() / 1000));
  const raw = Buffer.from(xml, "utf8");
  const received = await h.anon.post(`/api/webhooks/einvoice/${t.company.id}/inbound`, undefined, {
    raw,
    headers: {
      "Content-Type": "application/xml",
      "x-einvoice-timestamp": ts,
      "x-einvoice-signature": sign(raw, ts, t.company.id),
    },
  });
  expect(received.status, received.text).toBe(202);
  return { t, billId: bill.body.id as string, inboundId: received.body.id as string };
}

describe("T-459 inbound supplier credit note currency vs the linked bill", () => {
  it("[T-459] a EUR credit note linked to a USD bill is booked in EUR today (finding: no bill-currency default, no refusal)", async () => {
    const { t, billId, inboundId } = await setup();
    const conv = await t.as.post(
      `/api/companies/${t.company.id}/bills/inbound/${inboundId}/vendor-credit`,
      { bill_id: billId }
    );
    expect(conv.status, conv.text).toBe(201);

    const notes = await h.sql<{ currency: string; bill_id: string; rate: string }>(
      `SELECT currency, bill_id, exchange_rate::text AS rate
         FROM vendor_debit_notes WHERE company_id = $1`,
      [t.company.id]
    );
    expect(notes).toHaveLength(1);
    const bills = await h.sql<{ currency: string }>(
      `SELECT currency FROM vendor_bills WHERE id = $1`,
      [billId]
    );
    expect(bills[0].currency).toBe("USD");
    // Pinned: the note keeps the credit note's own currency and is linked to the USD bill.
    expect(notes[0].bill_id).toBe(billId);
    expect(notes[0].currency).toBe("EUR");
    expect(Number(notes[0].rate)).toBe(4);
  });

  it("[T-459] applying that EUR note to the USD bill is refused with CURRENCY_MISMATCH (409)", async () => {
    const { t, billId, inboundId } = await setup();
    const conv = await t.as.post(
      `/api/companies/${t.company.id}/bills/inbound/${inboundId}/vendor-credit`,
      { bill_id: billId }
    );
    expect(conv.status, conv.text).toBe(201);
    const noteId = (
      await h.sql<{ id: string }>(`SELECT id FROM vendor_debit_notes WHERE company_id = $1`, [
        t.company.id,
      ])
    )[0].id;
    const apply = await t.as.post(`/api/companies/${t.company.id}/debit-notes/${noteId}/apply`, {
      bill_id: billId,
      amount: 100,
    });
    expect(apply.status, apply.text).toBe(409);
    expect(apply.body.code).toBe("CURRENCY_MISMATCH");
  });
});
