/**
 * T-465: an inbound supplier e-invoice with one standard-rated line (5% VAT charged) and one
 * reverse-charge (AE) line must not become a bill-wide reverse-charge bill. The standard line's
 * VAT stays recoverable input VAT (Box 9); only the AE line self-accounts in Boxes 3 and 10; and
 * the bill total equals the supplier's payable amount.
 */
import crypto from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { fixtureCompany, mixedStandardReverseChargeFixture } from "../fixtures/pint-ae/fixtures";
import { useHarness } from "./harness";

const h = useHarness();
const SECRET = "inbound-test-secret-0123456789abcdef";
const BUYER_TRN = "100555666700003";

afterEach(() => {
  delete process.env.EINVOICE_INBOUND_WEBHOOK_SECRET;
});

describe("T-465 inbound mixed S + AE e-invoice", () => {
  it("keeps the S-line VAT in Box 9 and self-accounts only the AE line in Boxes 3 and 10", async () => {
    process.env.EINVOICE_INBOUND_WEBHOOK_SECRET = SECRET;
    const { generateEInvoiceXML } = await import("../../server/services/einvoice.service");
    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const t = await h.createTenant({ companyColumns: { trn_vat_number: BUYER_TRN } });

    const m = mixedStandardReverseChargeFixture;
    const xml = generateEInvoiceXML(
      { ...m.invoice, customerTrn: BUYER_TRN } as typeof m.invoice,
      m.lines,
      fixtureCompany,
      { ...m.customer, trn: BUYER_TRN, endpointId: BUYER_TRN.slice(0, 10) },
      m.opts
    ).xml;
    const raw = Buffer.from(xml, "utf8");
    const ts = String(Math.floor(Date.now() / 1000));
    const mac = crypto
      .createHmac("sha256", SECRET)
      .update(`${ts}.${t.company.id}.`)
      .update(raw)
      .digest("hex");
    const delivered = await h.anon.post(
      `/api/webhooks/einvoice/${t.company.id}/inbound`,
      undefined,
      {
        raw,
        headers: {
          "Content-Type": "application/xml",
          "x-einvoice-timestamp": ts,
          "x-einvoice-signature": `sha256=${mac}`,
          "x-einvoice-message-id": "asp-t465",
        },
      }
    );
    expect(delivered.status, delivered.text).toBe(201);
    expect(delivered.body.status).toBe("bill_created");
    const billId = delivered.body.billId as string;

    const submitted = await t.as.post(`/api/bills/${billId}/submit`, {});
    expect(submitted.status, submitted.text).toBe(200);
    const approved = await t.as.post(`/api/bills/${billId}/approve`, {});
    expect(approved.status, approved.text).toBe(200);

    const [bill] = await h.sql<{ total: string; vat: string; rc: boolean }>(
      `SELECT total_amount::text AS total, vat_amount::text AS vat, reverse_charge AS rc
         FROM vendor_bills WHERE id = $1`,
      [billId]
    );
    const lines = await h.sql<{ vat_supply_type: string; reverse_charge: boolean }>(
      `SELECT vat_supply_type, reverse_charge FROM bill_line_items
        WHERE bill_id = $1 ORDER BY created_at, id`,
      [billId]
    );
    expect(bill.rc).toBe(false);
    expect(lines.map((l) => l.vat_supply_type).sort()).toEqual([
      "reverse_charge",
      "standard_rated",
    ]);
    // Supplier payable: 800.00 + 25,000.00 + 40.00 VAT. No VAT is payable on the AE line.
    expect(Number(bill.total)).toBe(25840);

    const { boxesFils: b } = await computeVat201({
      companyId: t.company.id,
      from: "2027-01-01",
      to: "2027-03-31",
    });
    expect({
      box9Amount: b.box9ExpensesAmount,
      box9Vat: b.box9ExpensesVat,
      box3Amount: b.box3ReverseChargeAmount,
      box3Vat: b.box3ReverseChargeVat,
      box10Amount: b.box10ReverseChargeAmount,
      box10Vat: b.box10ReverseChargeVat,
    }).toEqual({
      box9Amount: 80000,
      box9Vat: 4000,
      box3Amount: 2500000,
      box3Vat: 125000,
      box10Amount: 2500000,
      box10Vat: 125000,
    });
  });
});
