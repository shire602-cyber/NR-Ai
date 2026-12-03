/**
 * T-332: zero-rated export (Z) and reverse-charge (AE) documents tie out three ways: the PINT AE
 * e-invoice XML, the general ledger and the VAT 201 boxes (computeVat201, read through the
 * canonical /vat/compute route). Everything is posted through the real invoice and bill routes.
 *
 * What the engine does (asserted as built, no engine code changed):
 *   - Z export invoice: Dr 1040 / Cr 4060 zero-rated sales, no 2020 output VAT, Box 4 only.
 *   - AE sale (domestic reverse charge, supplier side): the builder emits category AE only for a
 *     sales invoice flagged reverseCharge. The supplier posts Dr 1040 / Cr 4020 (Service Revenue, the default for an unlinked line) with no VAT and
 *     reports the value in Box 1 (emirate row) with zero VAT; the recipient self-accounts.
 *   - AE purchase (foreign supplier, import of services): Dr expense + Dr 1050 input VAT /
 *     Cr 2010 / Cr 2020 output VAT, equal amounts, so net VAT is zero. Boxes 3 and 10 carry it.
 * The e-invoice builder has no bill-side document: the AE XML belongs to the outbound sale.
 */
import { describe, expect, it, vi } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";
import type { EInvoiceParty } from "../../server/services/einvoice.service";
import { fixtureCompany, foreignBuyer, uaeBuyer } from "../fixtures/pint-ae/fixtures";

const h = useHarness();
const today = () => dubaiToday();

const SELLER_COLUMNS = {
  trn_vat_number: fixtureCompany.trnVatNumber,
  legal_name: "Pearl Trading L.L.C.",
  address_street: "Office 1204, Al Saqr Tower",
  address_city: "Dubai",
  address_country: "AE",
  emirate: "dubai",
  trade_licence_no: "CN-1234567",
  trade_licence_authority: "Dubai Department of Economy and Tourism",
  vat_filing_frequency: "Quarterly",
  vat_period_start_month: 1,
};

/** Calendar quarter (Jan start) containing today, as ISO dates. */
function currentQuarter(): { from: string; to: string } {
  const [y, m] = today().split("-").map(Number);
  const startMonth = Math.floor((m - 1) / 3) * 3 + 1;
  const endMonth = startMonth + 2;
  const lastDay = new Date(Date.UTC(y, endMonth, 0)).getUTCDate();
  const pad = (n: number) => String(n).padStart(2, "0");
  return { from: `${y}-${pad(startMonth)}-01`, to: `${y}-${pad(endMonth)}-${pad(lastDay)}` };
}

/** Journal lines of one source document as [code, debit, credit] (AED), sorted by code. */
async function linesOf(companyId: string, source: string, sourceId: string) {
  const rows = await h.sql<{ code: string; debit: string; credit: string }>(
    `SELECT a.code, SUM(jl.debit)::text AS debit, SUM(jl.credit)::text AS credit
       FROM journal_lines jl
       JOIN journal_entries je ON je.id = jl.entry_id
       JOIN accounts a ON a.id = jl.account_id
      WHERE je.company_id = $1 AND je.source = $2 AND je.source_id = $3::uuid
        AND je.status = 'posted'
      GROUP BY a.code ORDER BY a.code`,
    [companyId, source, sourceId]
  );
  return rows.map((r) => [r.code, Number(r.debit), Number(r.credit)]);
}

interface Scenario {
  t: Tenant;
  zInvoiceId: string;
  aeInvoiceId: string;
  billId: string;
}

let scenarioPromise: Promise<Scenario> | null = null;

/** One tenant, three issued documents; every test reads the same posted books. */
function scenario(): Promise<Scenario> {
  scenarioPromise ??= (async () => {
    const t = await h.createTenant({ companyColumns: SELLER_COLUMNS });
    const base = `/api/companies/${t.company.id}`;

    const z = await t.as.post(`${base}/invoices`, {
      customerName: foreignBuyer.name,
      date: today(),
      paymentTerms: "net30",
      placeOfSupplyEmirate: "dubai",
      lines: [
        {
          description: "Export of machine parts (FOB Jebel Ali)",
          quantity: 1,
          unitPrice: 5000,
          vatRate: 0,
          vatSupplyType: "zero_rated",
        },
      ],
    });
    expect(z.status, z.text).toBe(200);
    const zSent = await t.as.patch(`/api/invoices/${z.body.id}/status`, { status: "sent" });
    expect(zSent.status, zSent.text).toBe(200);

    const ae = await t.as.post(`${base}/invoices`, {
      customerName: uaeBuyer.name,
      customerTrn: uaeBuyer.trn,
      date: today(),
      paymentTerms: "net30",
      reverseCharge: true,
      placeOfSupplyEmirate: "dubai",
      lines: [
        {
          description: "Gold bullion 999.9 - 100g bar",
          quantity: 1,
          unitPrice: 25000,
          vatRate: 0,
          vatSupplyType: "reverse_charge",
        },
      ],
    });
    expect(ae.status, ae.text).toBe(200);
    const aeSent = await t.as.patch(`/api/invoices/${ae.body.id}/status`, { status: "sent" });
    expect(aeSent.status, aeSent.text).toBe(200);

    const marketing = await accountByCode(t, "5060");
    const bill = await t.as.post(`${base}/bills`, {
      vendor_name: "Google Ireland",
      vendor_trn: null,
      bill_number: "GI-T332-001",
      bill_date: today(),
      due_date: today(),
      reverse_charge: true,
      line_items: [
        {
          description: "Ads (import of services)",
          quantity: 1,
          unit_price: 2000,
          vat_rate: 5,
          account_id: marketing.id,
        },
      ],
    });
    expect(bill.status, bill.text).toBe(200);
    const approved = await t.as.post(`/api/bills/${bill.body.id}/approve`, {});
    expect(approved.status, approved.text).toBe(200);

    return { t, zInvoiceId: z.body.id, aeInvoiceId: ae.body.id, billId: bill.body.id };
  })();
  return scenarioPromise;
}

/** Build the PINT AE document from the stored invoice, the way the generate route does. */
async function buildXml(
  s: Scenario,
  invoiceId: string,
  customer: Partial<EInvoiceParty> & { name: string },
  lineExtras?: Array<{ gtin: string; rcmGoodsType: string }>
) {
  const { storage } = await import("../../server/storage");
  const { preflightEInvoice } = await import("../../server/services/einvoice-submit.service");
  const invoice = (await storage.getInvoice(invoiceId, s.t.company.id))!;
  const lines = await storage.getInvoiceLinesByInvoiceId(invoiceId);
  const company = (await storage.getCompany(s.t.company.id))!;
  const checked = await preflightEInvoice(invoice, lines, company, { customer, lineExtras });
  expect(checked.issues, JSON.stringify(checked.issues)).toEqual([]);
  expect(checked.valid, JSON.stringify(checked.validation)).toBe(true);
  return { xml: checked.built!.xml, invoice };
}

function subtotals(xml: string) {
  return [...xml.matchAll(/<cac:TaxSubtotal>([\s\S]*?)<\/cac:TaxSubtotal>/g)].map((m) => ({
    block: m[1],
    category: /<cac:TaxCategory>\s*<cbc:ID>(\w+)<\/cbc:ID>/.exec(m[1])?.[1],
    taxable: Number(/<cbc:TaxableAmount[^>]*>([\d.-]+)</.exec(m[1])?.[1]),
    tax: Number(/<cbc:TaxAmount[^>]*>([\d.-]+)</.exec(m[1])?.[1]),
  }));
}

const payable = (xml: string) => Number(/<cbc:PayableAmount[^>]*>([\d.-]+)</.exec(xml)?.[1]);

// Schematron validation of the documents plus the posted scenario can exceed the default.
vi.setConfig({ testTimeout: 60000 });

describe("T-332 zero-rated export (Z): e-invoice XML, GL and VAT 201 tie out", () => {
  it("[T-332] the XML carries category Z with zero tax and the export flag; no exemption reason", async () => {
    const s = await scenario();
    const customer = { ...foreignBuyer, endpointId: "9900000099", endpointScheme: "0235" };
    const { xml } = await buildXml(s, s.zInvoiceId, customer);
    const cats = [...xml.matchAll(/<cac:ClassifiedTaxCategory>\s*<cbc:ID>(\w+)<\/cbc:ID>/g)].map(
      (m) => m[1]
    );
    expect(cats).toEqual(["Z"]);
    const subs = subtotals(xml);
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({ category: "Z", taxable: 5000, tax: 0 });
    // The builder gives Z no TaxExemptionReason(Code) (only E, O and AE carry one).
    expect(xml).not.toContain("TaxExemptionReasonCode");
    // BTAE-02 exports flag and the deliver-to address of a non-UAE buyer.
    expect(xml).toMatch(/<cbc:ProfileExecutionID>[01]{7}1<\/cbc:ProfileExecutionID>/);
    expect(xml).toMatch(/<cac:DeliveryLocation>[\s\S]*<cbc:IdentificationCode>DE</);
    expect(payable(xml)).toBe(5000);
  });

  it("[T-332] the GL books revenue to zero-rated sales (4060) with no output VAT, and equals the XML payable", async () => {
    const s = await scenario();
    const entry = await linesOf(s.t.company.id, "invoice", s.zInvoiceId);
    expect(entry).toEqual([
      ["1040", 5000, 0],
      ["4060", 0, 5000],
    ]);
    expect(entry.some(([code]) => code === "2020")).toBe(false);
    const { xml } = await buildXml(s, s.zInvoiceId, {
      ...foreignBuyer,
      endpointId: "9900000099",
      endpointScheme: "0235",
    });
    const ar = entry.find(([code]) => code === "1040")!;
    expect(ar[1]).toBe(payable(xml));
  });
});

describe("T-332 reverse charge (AE): e-invoice XML, GL and VAT 201 tie out", () => {
  it("[T-332] the AE sale XML carries category AE, zero tax, the RC exemption reason and the goods type", async () => {
    const s = await scenario();
    const { xml } = await buildXml(s, s.aeInvoiceId, uaeBuyer, [
      { gtin: "06291234567890", rcmGoodsType: "DL8.48.3.1" },
    ]);
    const cats = [...xml.matchAll(/<cac:ClassifiedTaxCategory>\s*<cbc:ID>(\w+)<\/cbc:ID>/g)].map(
      (m) => m[1]
    );
    expect(cats).toEqual(["AE"]);
    const subs = subtotals(xml);
    expect(subs).toHaveLength(1);
    expect(subs[0]).toMatchObject({ category: "AE", taxable: 25000, tax: 0 });
    expect(subs[0].block).toContain(
      "<cbc:TaxExemptionReasonCode>VATEX-AE-RC</cbc:TaxExemptionReasonCode>"
    );
    expect(subs[0].block).toContain("<cbc:TaxExemptionReason>Reverse charge");
    // Line level: the same reason, plus the RCM goods type (BTAE-09) and GTIN.
    expect(xml).toMatch(
      /<cac:ClassifiedTaxCategory>[\s\S]*<cbc:TaxExemptionReasonCode>VATEX-AE-RC<\/cbc:TaxExemptionReasonCode>/
    );
    expect(xml).toContain("<cbc:NatureCode>DL8.48.3.1</cbc:NatureCode>");
    expect(xml).toContain('schemeID="0160">06291234567890<');
    expect(payable(xml)).toBe(25000);
  });

  it("[T-332] the AE sale posts no VAT; the AE purchase posts equal input and output VAT netting to zero", async () => {
    const s = await scenario();
    const sale = await linesOf(s.t.company.id, "invoice", s.aeInvoiceId);
    expect(sale).toEqual([
      ["1040", 25000, 0],
      ["4020", 0, 25000],
    ]);
    const { xml } = await buildXml(s, s.aeInvoiceId, uaeBuyer, [
      { gtin: "06291234567890", rcmGoodsType: "DL8.48.3.1" },
    ]);
    expect(sale.find(([code]) => code === "1040")![1]).toBe(payable(xml));

    // Foreign supplier, import of services: input VAT (1050) and output VAT (2020) are equal;
    // A/P (2010) owes the net only.
    const purchase = await linesOf(s.t.company.id, "bill", s.billId);
    expect(purchase).toEqual([
      ["1050", 100, 0],
      ["2010", 0, 2000],
      ["2020", 0, 100],
      ["5060", 2000, 0],
    ]);
    const input = purchase.find(([code]) => code === "1050")![1] as number;
    const output = purchase.find(([code]) => code === "2020")![2] as number;
    expect(input - output).toBe(0);
  });
});

describe("T-332 VAT 201 boxes from computeVat201 for the same documents", () => {
  it("[T-332] Z lands in Box 4, the AE sale in Box 1 (no VAT), the AE purchase in Boxes 3 and 10, net payable zero", async () => {
    const s = await scenario();
    const { from, to } = currentQuarter();
    const r = await s.t.as.get(
      `/api/companies/${s.t.company.id}/vat/compute?from=${from}&to=${to}`
    );
    expect(r.status, r.text).toBe(200);
    expect(r.body.boxes).toMatchObject({
      // Z export: zero-rated supplies, Box 4, no VAT.
      box4ZeroRatedAmount: 5000,
      // AE sale (supplier side): value only in the emirate row of Box 1, VAT zero.
      box1bDubaiAmount: 25000,
      box1bDubaiVat: 0,
      // AE purchase: Box 3 (output, reverse charge) and Box 10 (recoverable input) equal.
      box3ReverseChargeAmount: 2000,
      box3ReverseChargeVat: 100,
      box10ReverseChargeAmount: 2000,
      box10ReverseChargeVat: 100,
      box8TotalVat: 100,
      box11TotalVat: 100,
      box12TotalDueTax: 100,
      box13RecoverableTax: 100,
      box14PayableTax: 0,
    });
    // The GL output VAT (2020) in the period is exactly the Box 3 VAT: nothing from Z or the AE sale.
    const [gl] = await h.sql<{ out_vat: string; in_vat: string }>(
      `SELECT COALESCE(SUM(CASE WHEN a.code = '2020' THEN jl.credit - jl.debit END), 0)::text AS out_vat,
              COALESCE(SUM(CASE WHEN a.code = '1050' THEN jl.debit - jl.credit END), 0)::text AS in_vat
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
        WHERE je.company_id = $1 AND je.status = 'posted' AND je.reversed_by_entry_id IS NULL`,
      [s.t.company.id]
    );
    expect(Number(gl.out_vat)).toBe(r.body.boxes.box3ReverseChargeVat);
    expect(Number(gl.in_vat)).toBe(r.body.boxes.box10ReverseChargeVat);
  });
});
