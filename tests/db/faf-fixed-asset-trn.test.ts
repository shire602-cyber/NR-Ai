/**
 * T-471: the FAF purchase row of a fixed-asset acquisition and the supply row of a fixed-asset
 * disposal carry the counterparty TRN.
 *
 * An acquisition capitalised from a bill takes the bill's supplier TRN by the same rule as the bill
 * itself (bill TRN, else the vendor master's). A disposal takes the TRN of the one customer contact
 * of the same company with the buyer's name. An asset with no such link, and any other company's
 * vendor or customer, give no TRN. The VAT 201 boxes do not move.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();
const TRN = "100000000000003";
const BILL_TRN = "100222333400003";
const VENDOR_TRN = "100555666700003";
const BUYER_TRN = "100777888900003";
const OTHER_TRN = "100999000100003";
const FROM = "2026-09-01";
const TO = "2026-09-30";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;

function tenant(name: string) {
  return h.createTenant({
    name,
    companyColumns: {
      trn_vat_number: TRN,
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
}

async function vendor(t: Tenant, name: string, trn: string | null) {
  const [v] = await h.sql<{ id: string }>(
    `INSERT INTO vendors (company_id, name, trn) VALUES ($1, $2, $3) RETURNING id`,
    [t.company.id, name, trn]
  );
  return v.id;
}

async function contact(t: Tenant, name: string, trn: string | null) {
  await h.sql(`INSERT INTO customer_contacts (company_id, name, trn_number) VALUES ($1, $2, $3)`, [
    t.company.id,
    name,
    trn,
  ]);
}

/** An approved bill of 1,000 + 5% VAT on 1210 (office equipment): it opens a register asset. */
async function assetBill(t: Tenant, vendorId: string, vendorName: string, billTrn: string) {
  const office = await accountByCode(t, "1210");
  const b = await t.as.post(`${base(t)}/bills`, {
    vendor_id: vendorId,
    vendor_name: vendorName,
    vendor_trn: billTrn,
    bill_number: `FA-${Math.random().toString(36).slice(2, 8)}`,
    bill_date: "2026-09-10",
    due_date: "2026-12-31",
    line_items: [
      { description: "Desk", quantity: 1, unit_price: 1000, vat_rate: 5, account_id: office.id },
    ],
  });
  expect(b.status, b.text).toBe(200);
  expect((await t.as.post(`/api/bills/${b.body.id}/approve`, {})).status).toBe(200);
  const [fa] = await h.sql<{ id: string }>(
    `SELECT id FROM fixed_assets WHERE source_bill_id = $1`,
    [b.body.id]
  );
  expect(fa, "asset opened by the bill").toBeTruthy();
  // A bill-opened asset normally has acquisition_vat 0 (the bill row carries the VAT), so it gets
  // no acquisition row. Set it, as for an asset linked to its bill after being bought outright,
  // to reach the acquisition row this ticket is about.
  await h.sql(`UPDATE fixed_assets SET acquisition_vat = 50 WHERE id = $1`, [fa.id]);
  return { billId: b.body.id as string, assetId: fa.id };
}

/** An asset bought outright (no bill) with 3,000 input VAT. */
async function unlinkedAsset(t: Tenant) {
  const bank = await accountByCode(t, "1020");
  const a = await t.as.post(`${base(t)}/fixed-assets`, {
    assetName: "Forklift",
    category: "vehicles",
    purchaseDate: "2026-09-05",
    purchaseCost: 60000,
    salvageValue: 0,
    usefulLifeYears: 5,
    depreciationMethod: "straight_line",
  });
  expect(a.status, a.text).toBe(201);
  const cap = await t.as.post(`/api/fixed-assets/${a.body.id}/capitalize`, {
    paymentAccountId: bank.id,
    inputVat: 3000,
  });
  expect(cap.status, cap.text).toBe(200);
  return a.body.id as string;
}

async function dispose(t: Tenant, assetId: string, buyerName: string) {
  const d = await t.as.post(`/api/fixed-assets/${assetId}/dispose`, {
    disposalDate: "2026-09-20",
    disposalAmount: 4000,
    buyerName,
  });
  expect(d.status, d.text).toBe(200);
}

async function faf(t: Tenant) {
  const r = await t.as.get(`${base(t)}/reports/faf?from=${FROM}&to=${TO}&format=json`);
  expect(r.status, r.text).toBe(200);
  return r.body as {
    purchases: Array<{ transactionId: string; supplierTrn: string }>;
    supplies: Array<{ transactionId: string; customerTrn: string; customerName: string }>;
  };
}

const purchaseTrn = (f: Awaited<ReturnType<typeof faf>>, id: string) => {
  const row = f.purchases.find((p) => p.transactionId === id);
  expect(row, `purchase row ${id}`).toBeTruthy();
  return row!.supplierTrn;
};

describe("T-471 FAF fixed-asset counterparty TRN", () => {
  it("an acquisition from a bill with a blank TRN takes the vendor master's TRN, as the bill does", async () => {
    const t = await tenant("T471 Bill");
    const vendorId = await vendor(t, "Furniture LLC", VENDOR_TRN);
    const { billId, assetId } = await assetBill(t, vendorId, "Furniture LLC", BILL_TRN);
    await h.sql(`UPDATE vendor_bills SET vendor_trn = '  ' WHERE id = $1`, [billId]);
    const f = await faf(t);
    expect(purchaseTrn(f, assetId)).toBe(VENDOR_TRN);
    // The bill and the asset it opened use one expression, so a VAT group splits neither.
    expect(purchaseTrn(f, billId)).toBe(VENDOR_TRN);
  });

  it("an acquisition from a bill that carries its own TRN uses that TRN", async () => {
    const t = await tenant("T471 Own");
    const vendorId = await vendor(t, "Furniture LLC", VENDOR_TRN);
    const { billId, assetId } = await assetBill(t, vendorId, "Furniture LLC", BILL_TRN);
    await h.sql(`UPDATE vendor_bills SET vendor_trn = $2 WHERE id = $1`, [billId, BILL_TRN]);
    const f = await faf(t);
    expect(purchaseTrn(f, assetId)).toBe(BILL_TRN);
    expect(purchaseTrn(f, billId)).toBe(BILL_TRN);
  });

  it("an acquisition with no bill has no TRN", async () => {
    const t = await tenant("T471 Unlinked");
    const assetId = await unlinkedAsset(t);
    expect(purchaseTrn(await faf(t), assetId)).toBe("");
  });

  it("never uses another company's vendor TRN, even when the bill points at it", async () => {
    const t = await tenant("T471 Mine");
    const other = await tenant("T471 Other");
    const foreign = await vendor(other, "Furniture LLC", OTHER_TRN);
    const mine = await vendor(t, "Furniture LLC", null);
    const { billId, assetId } = await assetBill(t, mine, "Furniture LLC", BILL_TRN);
    await h.sql(`UPDATE vendor_bills SET vendor_trn = NULL, vendor_id = $2 WHERE id = $1`, [
      billId,
      foreign,
    ]);
    const f = await faf(t);
    expect(purchaseTrn(f, assetId)).toBe("");
    expect(purchaseTrn(f, billId)).toBe("");
  });

  it("a disposal to a customer with a TRN shows that TRN", async () => {
    const t = await tenant("T471 Sale");
    await contact(t, "Buyer LLC", BUYER_TRN);
    const assetId = await unlinkedAsset(t);
    await dispose(t, assetId, " buyer llc ");
    const f = await faf(t);
    const row = f.supplies.find((s) => s.transactionId === assetId);
    expect(row, "disposal supply row").toBeTruthy();
    expect(row).toMatchObject({ customerName: "buyer llc", customerTrn: BUYER_TRN });
  });

  it("a disposal with no matching customer, or two of the same name, has no TRN", async () => {
    const t = await tenant("T471 NoMatch");
    await contact(t, "Twin LLC", BUYER_TRN);
    await contact(t, "Twin LLC", OTHER_TRN);
    const a = await unlinkedAsset(t);
    await dispose(t, a, "Twin LLC");
    const b = await unlinkedAsset(t);
    await dispose(t, b, "Stranger Co");
    const f = await faf(t);
    for (const id of [a, b]) {
      expect(f.supplies.find((s) => s.transactionId === id)?.customerTrn).toBe("");
    }
  });

  it("never uses another company's customer TRN, and the VAT 201 boxes do not move", async () => {
    const t = await tenant("T471 Mine2");
    const other = await tenant("T471 Other2");
    await contact(other, "Buyer LLC", OTHER_TRN);
    const assetId = await unlinkedAsset(t);
    await dispose(t, assetId, "Buyer LLC");
    const f = await faf(t);
    expect(f.supplies.find((s) => s.transactionId === assetId)?.customerTrn).toBe("");

    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const before = await computeVat201({
      companyId: t.company.id,
      from: FROM,
      to: TO,
      allowIncomplete: true,
      includeGroup: false,
    });
    await contact(t, "Buyer LLC", BUYER_TRN);
    const after = await computeVat201({
      companyId: t.company.id,
      from: FROM,
      to: TO,
      allowIncomplete: true,
      includeGroup: false,
    });
    expect(after.boxesFils).toEqual(before.boxesFils);
    expect(
      after.contributions.find(
        (c) => c.sourceId === assetId && c.sourceType === "fixed_asset_disposal"
      )?.counterpartyTrn
    ).toBe(BUYER_TRN);
  });
});
