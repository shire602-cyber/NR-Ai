/**
 * T-471b: FAF fixed-asset rows carry the counterparty TRN recorded when the transaction happened
 * (buyer on a cash disposal, supplier on a paid acquisition). Everything goes through the routes;
 * asset state is never edited with SQL (SQL here only reads).
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

const h = useHarness();

const COMPANY = {
  trn_vat_number: "100000000000003",
  emirate: "dubai",
  vat_filing_frequency: "Quarterly",
  vat_period_start_month: 1,
};
const Q1 = { from: "2026-01-01", to: "2026-03-31" };
const Q2 = { from: "2026-04-01", to: "2026-06-30" };
const BUYER_TRN = "100444555500003";
const SUPPLIER_TRN = "100777888800003";
const TYPED_TRN = "100999000100003";

const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const tenant = () => h.createTenant({ companyColumns: COMPANY });

async function faf(t: Tenant, range = Q1) {
  const r = await t.as.get(`${base(t)}/reports/faf?from=${range.from}&to=${range.to}&format=json`);
  expect(r.status, r.text).toBe(200);
  return r.body as {
    supplies: { customerName: string; customerTrn: string; invoiceNo: string }[];
    purchases: {
      supplierName: string;
      supplierTrn: string;
      invoiceNo: string;
      purchaseValueFils: number;
      vatValueFils: number;
    }[];
  };
}

async function contact(t: Tenant, name: string, trnNumber?: string) {
  const r = await t.as.post(`${base(t)}/customer-contacts`, { name, trnNumber });
  expect(r.status, r.text).toBeLessThan(300);
  return r.body.id as string;
}

async function vendor(t: Tenant, name: string, trn?: string) {
  const r = await t.as.post(`${base(t)}/vendors`, { name, trn });
  expect(r.status, r.text).toBeLessThan(300);
  return r.body.id as string;
}

async function paidAsset(t: Tenant, extra: Record<string, unknown> = {}, name = "Server") {
  const bank = await accountByCode(t, "1020");
  const a = await t.as.post(`${base(t)}/fixed-assets`, {
    assetName: name,
    category: "Computer Equipment",
    purchaseDate: "2026-02-10",
    purchaseCost: 20000,
    usefulLifeYears: 4,
    paymentAccountId: bank.id,
    inputVat: 1000,
    ...extra,
  });
  return a;
}

async function dispose(t: Tenant, assetId: string, extra: Record<string, unknown> = {}) {
  return t.as.post(`/api/fixed-assets/${assetId}/dispose`, {
    disposalDate: "2026-03-20",
    disposalAmount: 5000,
    buyerName: "Buyer LLC",
    vatTreatment: "standard",
    ...extra,
  });
}

describe("T-471b FAF fixed-asset counterparty TRN snapshot", () => {
  it("captures the buyer TRN from the contact on a cash disposal and keeps it after the contact changes", async () => {
    const t = await tenant();
    const contactId = await contact(t, "Buyer LLC", BUYER_TRN);
    const a = await paidAsset(t);
    expect(a.status, a.text).toBe(201);
    const d = await dispose(t, a.body.id, { buyerContactId: contactId });
    expect(d.status, d.text).toBe(200);

    const before = await faf(t);
    const row = before.supplies.find((s) => s.customerName === "Buyer LLC");
    expect(row?.customerTrn).toBe(BUYER_TRN);

    // Edit, rename, duplicate and delete the contact: the filed FAF does not move.
    const up = await t.as.patch(`${base(t)}/customer-contacts/${contactId}`, {
      name: "Renamed Buyer",
      trnNumber: "100111222200003",
    });
    expect(up.status, up.text).toBeLessThan(300);
    await contact(t, "Buyer LLC", "100333444400003");
    const del = await t.as.delete(`${base(t)}/customer-contacts/${contactId}`);
    expect(del.status, del.text).toBeLessThan(300);

    const after = await faf(t);
    expect(after.supplies).toEqual(before.supplies);
    expect(after.supplies.find((s) => s.customerName === "Buyer LLC")?.customerTrn).toBe(BUYER_TRN);
  });

  it("a typed buyerTrn wins over the contact's, and an invalid one is a 400", async () => {
    const t = await tenant();
    const contactId = await contact(t, "Buyer LLC", BUYER_TRN);
    const a = await paidAsset(t);
    expect(a.status, a.text).toBe(201);
    const bad = await dispose(t, a.body.id, { buyerContactId: contactId, buyerTrn: "12345" });
    expect(bad.status, bad.text).toBe(400);
    const ok = await dispose(t, a.body.id, { buyerContactId: contactId, buyerTrn: TYPED_TRN });
    expect(ok.status, ok.text).toBe(200);
    const f = await faf(t);
    expect(f.supplies.find((s) => s.customerName === "Buyer LLC")?.customerTrn).toBe(TYPED_TRN);
  });

  it("captures the supplier TRN and name on a paid acquisition and keeps them after the vendor changes", async () => {
    const t = await tenant();
    const vendorId = await vendor(t, "Supplier LLC", SUPPLIER_TRN);
    const a = await paidAsset(t, { vendorId });
    expect(a.status, a.text).toBe(201);

    const before = await faf(t);
    const row = before.purchases.find((p) => p.invoiceNo === "Server");
    expect(row).toMatchObject({ supplierTrn: SUPPLIER_TRN, supplierName: "Supplier LLC" });

    const up = await t.as.patch(`${base(t)}/vendors/${vendorId}`, {
      name: "Renamed Supplier",
      trn: "100111222200003",
    });
    expect(up.status, up.text).toBeLessThan(300);
    await vendor(t, "Supplier LLC", "100333444400003");
    const del = await t.as.delete(`${base(t)}/vendors/${vendorId}`);
    expect(del.status, del.text).toBeLessThan(300);

    const after = await faf(t);
    expect(after.purchases).toEqual(before.purchases);
  });

  it("captures a typed supplier TRN and name on the capitalize route", async () => {
    const t = await tenant();
    const bank = await accountByCode(t, "1020");
    const a = await t.as.post(`${base(t)}/fixed-assets`, {
      assetName: "Press",
      category: "Machinery",
      purchaseDate: "2026-02-10",
      purchaseCost: 20000,
      usefulLifeYears: 4,
    });
    expect(a.status, a.text).toBe(201);
    const bad = await t.as.post(`/api/fixed-assets/${a.body.id}/capitalize`, {
      paymentAccountId: bank.id,
      inputVat: 1000,
      date: "2026-02-10",
      supplierTrn: "abc",
    });
    expect(bad.status, bad.text).toBe(400);
    const ok = await t.as.post(`/api/fixed-assets/${a.body.id}/capitalize`, {
      paymentAccountId: bank.id,
      inputVat: 1000,
      date: "2026-02-10",
      supplierName: "Typed Supplier",
      supplierTrn: TYPED_TRN,
    });
    expect(ok.status, ok.text).toBe(200);
    const f = await faf(t);
    expect(f.purchases.find((p) => p.invoiceNo === "Press")).toMatchObject({
      supplierTrn: TYPED_TRN,
      supplierName: "Typed Supplier",
    });
  });

  it("a partial capitalize body keeps the supplier columns it does not send", async () => {
    const t = await tenant();
    const bank = await accountByCode(t, "1020");
    const vendorId = await vendor(t, "Supplier LLC", SUPPLIER_TRN);
    const newAsset = async (name: string) => {
      const a = await t.as.post(`${base(t)}/fixed-assets`, {
        assetName: name,
        category: "Machinery",
        purchaseDate: "2026-02-10",
        purchaseCost: 20000,
        usefulLifeYears: 4,
        vendorId,
      });
      expect(a.status, a.text).toBe(201);
      return a.body.id as string;
    };
    const cols = async (id: string) =>
      (
        await h.sql<{ v: string | null; n: string | null; t: string | null }>(
          `SELECT supplier_vendor_id AS v, supplier_name AS n, supplier_trn AS t
             FROM fixed_assets WHERE id = $1`,
          [id]
        )
      )[0];
    const cap = (id: string, extra: Record<string, unknown>) =>
      t.as.post(`/api/fixed-assets/${id}/capitalize`, {
        paymentAccountId: bank.id,
        inputVat: 1000,
        date: "2026-02-10",
        ...extra,
      });

    const one = await newAsset("Press A");
    expect(await cols(one)).toEqual({ v: vendorId, n: "Supplier LLC", t: SUPPLIER_TRN });
    const r1 = await cap(one, { supplierName: "Typed Name" });
    expect(r1.status, r1.text).toBe(200);
    // A different typed name with no vendor or TRN is a different supplier: nothing is mixed.
    expect(await cols(one)).toEqual({ v: null, n: "Typed Name", t: null });

    const two = await newAsset("Press B");
    const r2 = await cap(two, { supplierTrn: TYPED_TRN });
    expect(r2.status, r2.text).toBe(200);
    expect(await cols(two)).toEqual({ v: vendorId, n: "Supplier LLC", t: TYPED_TRN });
  });

  it("capitalize never mixes two suppliers in one snapshot", async () => {
    const t = await tenant();
    const bank = await accountByCode(t, "1020");
    const vendorA = await vendor(t, "Supplier A", SUPPLIER_TRN);
    const vendorB = await vendor(t, "Supplier B");
    const run = async (name: string, extra: Record<string, unknown>) => {
      const a = await t.as.post(`${base(t)}/fixed-assets`, {
        assetName: name,
        category: "Machinery",
        purchaseDate: "2026-02-10",
        purchaseCost: 20000,
        usefulLifeYears: 4,
        vendorId: vendorA,
      });
      expect(a.status, a.text).toBe(201);
      const r = await t.as.post(`/api/fixed-assets/${a.body.id}/capitalize`, {
        paymentAccountId: bank.id,
        inputVat: 1000,
        date: "2026-02-10",
        ...extra,
      });
      expect(r.status, r.text).toBe(200);
      return (
        await h.sql<{ v: string | null; n: string | null; t: string | null }>(
          `SELECT supplier_vendor_id AS v, supplier_name AS n, supplier_trn AS t
             FROM fixed_assets WHERE id = $1`,
          [a.body.id]
        )
      )[0];
    };
    expect(await run("Mix 1", { vendorId: vendorB })).toEqual({
      v: vendorB,
      n: "Supplier B",
      t: null,
    });
    expect(await run("Mix 2", { supplierName: "Other Co" })).toEqual({
      v: null,
      n: "Other Co",
      t: null,
    });
    expect(await run("Mix 4", { supplierName: "Other Co", supplierTrn: TYPED_TRN })).toEqual({
      v: null,
      n: "Other Co",
      t: TYPED_TRN,
    });
    expect(await run("Mix 3", { supplierName: "Supplier A", supplierTrn: TYPED_TRN })).toEqual({
      v: vendorA,
      n: "Supplier A",
      t: TYPED_TRN,
    });
  });

  it("a second capitalize with supplier fields is a 409 and leaves the snapshot unchanged", async () => {
    const t = await tenant();
    const vendorId = await vendor(t, "Supplier LLC", SUPPLIER_TRN);
    const a = await paidAsset(t, { vendorId });
    expect(a.status, a.text).toBe(201);
    const bank = await accountByCode(t, "1020");
    const again = await t.as.post(`/api/fixed-assets/${a.body.id}/capitalize`, {
      paymentAccountId: bank.id,
      supplierName: "Someone Else",
      supplierTrn: TYPED_TRN,
    });
    expect(again.status, again.text).toBe(409);
    const [row] = await h.sql<{ n: string; t: string }>(
      `SELECT supplier_name AS n, supplier_trn AS t FROM fixed_assets WHERE id = $1`,
      [a.body.id]
    );
    expect(row).toEqual({ n: "Supplier LLC", t: SUPPLIER_TRN });
    const f = await faf(t);
    expect(f.purchases.find((p) => p.invoiceNo === "Server")).toMatchObject({
      supplierTrn: SUPPLIER_TRN,
      supplierName: "Supplier LLC",
    });
  });

  it("a typed buyerTrn on a credit disposal is a 400 with its own code", async () => {
    const t = await tenant();
    const a = await paidAsset(t);
    expect(a.status, a.text).toBe(201);
    const r = await dispose(t, a.body.id, { onCredit: true, buyerTrn: TYPED_TRN });
    expect(r.status, r.text).toBe(400);
    expect(r.body.code).toBe("BUYER_TRN_NOT_ALLOWED_ON_CREDIT");
  });

  it("buyer_name falls back to the contact's name when none is typed", async () => {
    const t = await tenant();
    const contactId = await contact(t, "Contact Co", BUYER_TRN);
    const a = await paidAsset(t);
    expect(a.status, a.text).toBe(201);
    const d = await dispose(t, a.body.id, { buyerContactId: contactId, buyerName: undefined });
    expect(d.status, d.text).toBe(200);
    const [row] = await h.sql<{ b: string }>(
      `SELECT buyer_name AS b FROM fixed_assets WHERE id = $1`,
      [a.body.id]
    );
    expect(row.b).toBe("Contact Co");
    const f = await faf(t);
    expect(f.supplies.find((s) => s.customerName === "Contact Co")?.customerTrn).toBe(BUYER_TRN);
  });

  it("a credit disposal reaches the FAF from its invoice with the customer's TRN", async () => {
    const t = await tenant();
    const contactId = await contact(t, "Credit Buyer", BUYER_TRN);
    const a = await paidAsset(t);
    expect(a.status, a.text).toBe(201);
    const d = await dispose(t, a.body.id, {
      onCredit: true,
      buyerContactId: contactId,
      buyerName: "Credit Buyer",
    });
    expect(d.status, d.text).toBe(200);
    const [row] = await h.sql<{ trn: string | null; inv: string | null }>(
      `SELECT buyer_trn AS trn, disposal_invoice_id AS inv FROM fixed_assets WHERE id = $1`,
      [a.body.id]
    );
    expect(row.inv).toBeTruthy();
    expect(row.trn).toBeNull();
    const f = await faf(t);
    const rows = f.supplies.filter((s) => s.customerName === "Credit Buyer");
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((s) => s.customerTrn === BUYER_TRN)).toBe(true);
  });

  it("another tenant's contact or vendor id is a 404", async () => {
    const t = await tenant();
    const other = await tenant();
    const foreignContact = await contact(other, "Foreign Buyer", BUYER_TRN);
    const foreignVendor = await vendor(other, "Foreign Supplier", SUPPLIER_TRN);

    const a = await paidAsset(t);
    expect(a.status, a.text).toBe(201);
    const d = await dispose(t, a.body.id, { buyerContactId: foreignContact });
    expect(d.status, d.text).toBe(404);

    const c = await paidAsset(t, { vendorId: foreignVendor }, "Other");
    expect(c.status, c.text).toBe(404);

    const bare = await t.as.post(`${base(t)}/fixed-assets`, {
      assetName: "Press",
      category: "Machinery",
      purchaseDate: "2026-02-10",
      purchaseCost: 20000,
      usefulLifeYears: 4,
    });
    expect(bare.status, bare.text).toBe(201);
    const bank = await accountByCode(t, "1020");
    const cap = await t.as.post(`/api/fixed-assets/${bare.body.id}/capitalize`, {
      paymentAccountId: bank.id,
      vendorId: foreignVendor,
    });
    expect(cap.status, cap.text).toBe(404);
  });

  it("a reversed capitalisation carries the same supplier TRN with negative amounts", async () => {
    const t = await tenant();
    const vendorId = await vendor(t, "Supplier LLC", SUPPLIER_TRN);
    const a = await paidAsset(t, { vendorId });
    expect(a.status, a.text).toBe(201);
    const [{ capitalization_entry_id: entryId }] = await h.sql<{ capitalization_entry_id: string }>(
      `SELECT capitalization_entry_id FROM fixed_assets WHERE company_id = $1`,
      [t.company.id]
    );
    // No route reverses a fixed-asset capitalisation (the journal route answers 409 and sends the
    // user to the register), so use the ledger kernel as t608-fa-reversal-clawback does.
    const { reverseEntry } = await import("../../server/ledger");
    await reverseEntry(
      entryId,
      { date: "2026-04-10", reason: "Asset returned" },
      { actorId: t.user.id, companyId: t.company.id }
    );

    const q1 = await faf(t, Q1);
    const q2 = await faf(t, Q2);
    const original = q1.purchases.find((p) => p.invoiceNo === "Server");
    const reversal = q2.purchases.find((p) => p.invoiceNo === "Server");
    expect(original).toMatchObject({ supplierTrn: SUPPLIER_TRN, supplierName: "Supplier LLC" });
    expect(reversal).toMatchObject({ supplierTrn: SUPPLIER_TRN, supplierName: "Supplier LLC" });
    expect(reversal!.purchaseValueFils).toBe(-original!.purchaseValueFils);
    expect(reversal!.vatValueFils).toBe(-original!.vatValueFils);
  });

  it("is blank when nothing was captured, and VAT 201 boxes do not depend on the TRN", async () => {
    const withTrn = await tenant();
    const without = await tenant();
    const contactId = await contact(withTrn, "Buyer LLC", BUYER_TRN);
    const vendorId = await vendor(withTrn, "Supplier LLC", SUPPLIER_TRN);
    for (const [t, extraAcq, extraDisp] of [
      [withTrn, { vendorId }, { buyerContactId: contactId }],
      [without, {}, {}],
    ] as const) {
      const a = await paidAsset(t, extraAcq);
      expect(a.status, a.text).toBe(201);
      const d = await dispose(t, a.body.id, extraDisp);
      expect(d.status, d.text).toBe(200);
    }

    const blank = await faf(without);
    expect(blank.supplies.find((s) => s.customerName === "Buyer LLC")?.customerTrn).toBe("");
    expect(blank.purchases.find((p) => p.invoiceNo === "Server")?.supplierTrn).toBe("");
    const filled = await faf(withTrn);
    expect(filled.supplies.find((s) => s.customerName === "Buyer LLC")?.customerTrn).toBe(
      BUYER_TRN
    );

    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const a = await computeVat201({ companyId: withTrn.company.id, ...Q1, allowIncomplete: true });
    const b = await computeVat201({ companyId: without.company.id, ...Q1, allowIncomplete: true });
    expect(a.boxesFils).toEqual(b.boxesFils);
    expect(a.boxesFils.box9ExpensesVat).toBeGreaterThan(0);
  });
});

describe("T-2016 capitalize supplier merge rule: a stored TRN with no stored name", () => {
  type Cols = { v: string | null; n: string | null; t: string | null };

  async function capitalized(
    t: Tenant,
    name: string,
    stored: Record<string, unknown>,
    body: Record<string, unknown>
  ) {
    const bank = await accountByCode(t, "1020");
    const a = await t.as.post(`${base(t)}/fixed-assets`, {
      assetName: name,
      category: "Machinery",
      purchaseDate: "2026-02-10",
      purchaseCost: 20000,
      usefulLifeYears: 4,
      ...stored,
    });
    expect(a.status, a.text).toBe(201);
    const r = await t.as.post(`/api/fixed-assets/${a.body.id}/capitalize`, {
      paymentAccountId: bank.id,
      inputVat: 1000,
      date: "2026-02-10",
      ...body,
    });
    expect(r.status, r.text).toBe(200);
    const [cols] = await h.sql<Cols>(
      `SELECT supplier_vendor_id AS v, supplier_name AS n, supplier_trn AS t
         FROM fixed_assets WHERE id = $1`,
      [a.body.id]
    );
    return cols;
  }

  it("drops the stored TRN when only a name is typed, and keeps Box 9 and the VAT issues clean", async () => {
    const t = await tenant();
    const cols = await capitalized(
      t,
      "Case 1",
      { supplierTrn: SUPPLIER_TRN },
      { supplierName: "Typed Co" }
    );
    expect(cols).toEqual({ v: null, n: "Typed Co", t: null });
    const f = await faf(t);
    const row = f.purchases.find((p) => p.invoiceNo === "Case 1");
    expect(row?.supplierName).toBe("Typed Co");
    expect(row?.supplierTrn).toBe("");

    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const vat = await computeVat201({ companyId: t.company.id, ...Q1, allowIncomplete: true });
    expect(vat.boxesFils.box9ExpensesVat).toBeGreaterThan(0);
    expect(vat.issues.some((i) => i.code === "INPUT_VAT_NO_SUPPLIER_TRN")).toBe(false);
  });

  it("keeps the stored TRN when the body sends the same TRN with the name", async () => {
    const t = await tenant();
    const cols = await capitalized(
      t,
      "Case 2",
      { supplierTrn: SUPPLIER_TRN },
      { supplierName: "Typed Co", supplierTrn: SUPPLIER_TRN }
    );
    expect(cols).toEqual({ v: null, n: "Typed Co", t: SUPPLIER_TRN });
    const f = await faf(t);
    expect(f.purchases.find((p) => p.invoiceNo === "Case 2")).toMatchObject({
      supplierName: "Typed Co",
      supplierTrn: SUPPLIER_TRN,
    });
  });

  it("a different typed TRN with the name wins", async () => {
    const t = await tenant();
    const cols = await capitalized(
      t,
      "Case 3",
      { supplierTrn: SUPPLIER_TRN },
      { supplierName: "Typed Co", supplierTrn: TYPED_TRN }
    );
    expect(cols).toEqual({ v: null, n: "Typed Co", t: TYPED_TRN });
  });

  it("a vendorId with no TRN replaces the stored TRN", async () => {
    const t = await tenant();
    const vendorId = await vendor(t, "Plain Vendor");
    const cols = await capitalized(t, "Case 4", { supplierTrn: SUPPLIER_TRN }, { vendorId });
    expect(cols).toEqual({ v: vendorId, n: "Plain Vendor", t: null });
  });

  it("no supplier fields keeps the stored TRN", async () => {
    const t = await tenant();
    const cols = await capitalized(t, "Case 5", { supplierTrn: SUPPLIER_TRN }, {});
    expect(cols).toEqual({ v: null, n: null, t: SUPPLIER_TRN });
  });

  it("a stored name with only a typed TRN keeps the name", async () => {
    const t = await tenant();
    const cols = await capitalized(
      t,
      "Case 6",
      { supplierName: "Named Co" },
      { supplierTrn: TYPED_TRN }
    );
    expect(cols).toEqual({ v: null, n: "Named Co", t: TYPED_TRN });
  });

  it("the same name (case and spacing aside) keeps the stored TRN", async () => {
    const t = await tenant();
    const cols = await capitalized(
      t,
      "Case 7",
      { supplierName: "Named Co", supplierTrn: SUPPLIER_TRN },
      { supplierName: "  named co " }
    );
    expect(cols).toEqual({ v: null, n: "named co", t: SUPPLIER_TRN });
  });
});
