/**
 * T-459: pins what happens when an inbound e-invoice supplier credit note is converted against a
 * bill through POST /api/companies/:companyId/bills/inbound/:inboundId/vendor-credit.
 *
 * Contract (after T-452 / PR #765): createVendorCreditFromInbound passes the credit note's own
 * currency (parsed.currency) to createDebitNote, which refuses a linked note whose currency
 * differs from the bill's (409 CURRENCY_MISMATCH). A EUR credit note against a USD bill is
 * therefore refused at conversion: no vendor_debit_notes row, and the inbound document stays
 * 'received' (unconverted) so it can be retried. A credit note in the bill's own currency
 * converts (201) and is linked to the bill.
 */
import crypto from "node:crypto";
import { afterEach, beforeAll, describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import { PINT_AE_FIXTURES, fixtureCompany, type PintAeFixture } from "../fixtures/pint-ae/fixtures";

const h = useHarness();
const SECRET = "inbound-test-secret-0123456789abcdef";
const SUPPLIER_TRN = "100123456700003"; // the credit-note fixture supplier (T-481: a linked bill must be this supplier)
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

async function setup(noteCurrency: string, noteRate: number) {
  process.env.EINVOICE_INBOUND_WEBHOOK_SECRET = SECRET;
  const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });
  const bill = await t.as.post(`/api/companies/${t.company.id}/bills`, {
    vendor_name: "Pearl Trading LLC",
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
    {
      ...f.invoice,
      date: new Date("2026-08-20T09:30:00.000Z"),
      currency: noteCurrency,
      exchangeRate: noteRate,
    },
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
  it("[T-459] a EUR credit note linked to a USD bill is refused (409 CURRENCY_MISMATCH), creates no note and stays retryable", async () => {
    const { t, billId, inboundId } = await setup("EUR", 4);
    const url = `/api/companies/${t.company.id}/bills/inbound/${inboundId}/vendor-credit`;
    const conv = await t.as.post(url, { bill_id: billId });
    expect(conv.status, conv.text).toBe(409);
    expect(conv.body.code).toBe("CURRENCY_MISMATCH");

    const notes = await h.sql<{ id: string }>(
      `SELECT id FROM vendor_debit_notes WHERE company_id = $1`,
      [t.company.id]
    );
    expect(notes).toHaveLength(0);

    // The inbound document was not claimed: still 'received', no note linked.
    const inbound = await h.sql<{ status: string; debit_note_id: string | null }>(
      `SELECT status, debit_note_id FROM einvoice_inbound_documents WHERE id = $1`,
      [inboundId]
    );
    expect(inbound[0].status).toBe("received");
    expect(inbound[0].debit_note_id).toBeNull();

    // Retryable: the same call is refused for the same reason, not as already converted.
    const retry = await t.as.post(url, { bill_id: billId });
    expect(retry.status, retry.text).toBe(409);
    expect(retry.body.code).toBe("CURRENCY_MISMATCH");
  });

  it("[T-459] a credit note in the bill's own currency (USD) converts, returns 201 and links to the bill", async () => {
    const { t, billId, inboundId } = await setup("USD", 3.67);
    const conv = await t.as.post(
      `/api/companies/${t.company.id}/bills/inbound/${inboundId}/vendor-credit`,
      { bill_id: billId }
    );
    expect(conv.status, conv.text).toBe(201);
    const notes = await h.sql<{ currency: string; bill_id: string }>(
      `SELECT currency, bill_id FROM vendor_debit_notes WHERE company_id = $1`,
      [t.company.id]
    );
    expect(notes).toHaveLength(1);
    expect(notes[0].bill_id).toBe(billId);
    expect(notes[0].currency).toBe("USD");
    const inbound = await h.sql<{ status: string; debit_note_id: string | null }>(
      `SELECT status, debit_note_id FROM einvoice_inbound_documents WHERE id = $1`,
      [inboundId]
    );
    expect(inbound[0].status).toBe("credit_created");
    expect(inbound[0].debit_note_id).not.toBeNull();
  });
});
