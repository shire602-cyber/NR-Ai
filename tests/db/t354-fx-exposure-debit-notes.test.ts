/**
 * T-354: FX exposure includes the unapplied remainder of foreign vendor debit notes. A debit note
 * debits 2010 in full when raised, so what is not yet applied to a bill is foreign A/P that
 * revaluation must restate. It enters as a negative payable item; a fully applied note adds none.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
let t: Tenant;
let other: Tenant;
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));
const base = () => `/api/companies/${t.company.id}`;
const ids: Record<string, string> = {};

async function usdBill(number: string, who: Tenant = t, currency = "USD") {
  const b = await who.as.post(`/api/companies/${who.company.id}/bills`, {
    vendor_name: "Overseas SaaS Inc",
    bill_number: number,
    bill_date: daysAgo(20),
    due_date: daysAgo(5),
    currency,
    line_items: [{ description: "SaaS", quantity: 1, unit_price: 200, vat_rate: 5 }],
  });
  expect(b.status, b.text).toBe(200);
  const a = await who.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  ids[number] = b.body.id;
  return b.body.id as string;
}

async function debitNote(key: string, billId: string, who: Tenant = t, currency = "USD") {
  const dn = await who.as.post(`/api/companies/${who.company.id}/debit-notes`, {
    bill_id: billId,
    note_date: daysAgo(12),
    currency,
    reason: "Service credit",
    lines: [{ description: "Credit", amount: 100, vat_rate: 5 }],
  });
  expect(dn.status, dn.text).toBe(201);
  ids[key] = dn.body.id;
  return dn.body.id as string;
}

async function applyNote(noteId: string, billId: string, amount: number) {
  const ap = await t.as.post(`${base()}/debit-notes/${noteId}/apply`, {
    bill_id: billId,
    amount,
    date: daysAgo(11),
  });
  expect(ap.status, ap.text).toBe(200);
}

beforeAll(async () => {
  t = await h.createTenant();
  const rate = await t.as.post(`${base()}/exchange-rates`, {
    fromCurrency: "USD",
    rate: 3.6725,
    effectiveDate: daysAgo(40),
  });
  expect(rate.status, rate.text).toBeLessThan(300);
  const b1 = await usdBill("DN-B1");
  const b2 = await usdBill("DN-B2");
  const partial = await debitNote("partial", b1); // 105 total
  const full = await debitNote("full", b2); // 105 total
  await applyNote(partial, b1, 50); // 55 unapplied
  await applyNote(full, b2, 105); // 0 unapplied

  // Must stay out of the exposure: voided, base currency, and another tenant's USD note.
  const b3 = await usdBill("DN-B3");
  const voided = await debitNote("voided", b3);
  const v = await t.as.post(`${base()}/debit-notes/${voided}/void`, {
    reason: "Entered in error",
  });
  expect(v.status, v.text).toBeLessThan(300);
  const b4 = await usdBill("DN-B4", t, "AED");
  await debitNote("aed", b4, t, "AED");
  other = await h.createTenant({ name: "OtherDn" });
  const r2 = await other.as.post(`/api/companies/${other.company.id}/exchange-rates`, {
    fromCurrency: "USD",
    rate: 3.6725,
    effectiveDate: daysAgo(40),
  });
  expect(r2.status, r2.text).toBeLessThan(300);
  const b5 = await usdBill("DN-B5", other);
  await debitNote("other", b5, other);
});

describe("T-354 FX exposure: unapplied foreign vendor debit notes", () => {
  it("a partly applied note adds its unapplied remainder as a negative payable", async () => {
    const { computeFxExposure } = await import("../../server/services/fx/exposure");
    const exposure = await computeFxExposure(t.company.id, daysAgo(0));
    const item = exposure.items.find((i) => i.entityId === ids.partial)!;
    expect(item.kind).toBe("payable");
    expect(item.entityType).toBe("debit_note");
    expect(item.foreignFils).toBe(-5500);
    expect(item.bookFils).toBeLessThan(0);
    expect(item.currentFils).toBeLessThan(0);
    // Same rate booked and remeasured: no gain or loss yet.
    expect(item.gainLossFils).toBe(0);
  });

  it("a fully applied note contributes nothing", async () => {
    const { computeFxExposure } = await import("../../server/services/fx/exposure");
    const exposure = await computeFxExposure(t.company.id, daysAgo(0));
    expect(exposure.items.find((i) => i.entityId === ids.full)).toBeUndefined();
  });

  it("the bills still show only what the applications left open", async () => {
    const { computeFxExposure } = await import("../../server/services/fx/exposure");
    const exposure = await computeFxExposure(t.company.id, daysAgo(0));
    // 200 + 10 VAT = 210; 50 applied -> 160; 105 applied -> 105.
    expect(exposure.items.find((i) => i.entityId === ids["DN-B1"])!.foreignFils).toBe(16000);
    expect(exposure.items.find((i) => i.entityId === ids["DN-B2"])!.foreignFils).toBe(10500);
  });

  it("a rate rise on the remainder is a gain that nets into the payable total", async () => {
    const rate = await t.as.post(`${base()}/exchange-rates`, {
      fromCurrency: "USD",
      rate: 3.7725,
      effectiveDate: daysAgo(1),
    });
    expect(rate.status, rate.text).toBeLessThan(300);
    const { computeFxExposure } = await import("../../server/services/fx/exposure");
    const exposure = await computeFxExposure(t.company.id, daysAgo(0));
    const note = exposure.items.find((i) => i.entityId === ids.partial)!;
    // 55.00 USD x 0.10 = 5.50 AED reduction in the liability reduction -> gain 550 fils.
    expect(note.gainLossFils).toBe(550);
    const payables = exposure.items.filter((i) => i.kind === "payable");
    expect(exposure.totals.payableFils).toBe(payables.reduce((s, i) => s + i.gainLossFils, 0));
  });

  it("excludes voided, base-currency and other-tenant debit notes", async () => {
    const { computeFxExposure } = await import("../../server/services/fx/exposure");
    const exposure = await computeFxExposure(t.company.id, daysAgo(0));
    for (const key of ["voided", "aed", "other"]) {
      expect(
        exposure.items.find((i) => i.entityId === ids[key]),
        key
      ).toBeUndefined();
    }
    expect(exposure.items.filter((i) => i.entityType === "debit_note")).toHaveLength(1);
  });

  it("the 550 fils gain on the remainder is a debit on A/P 2010 in the revaluation lines", async () => {
    const { computeFxExposure } = await import("../../server/services/fx/exposure");
    const { buildRevaluationLines } = await import("../../server/services/fx/revaluation");
    const full = await computeFxExposure(t.company.id, daysAgo(0));
    const note = full.items.find((i) => i.entityId === ids.partial)!;
    const exposure = {
      ...full,
      items: [note],
      totals: {
        ...full.totals,
        receivableFils: 0,
        payableFils: note.gainLossFils,
        netFils: note.gainLossFils,
      },
    };
    const ref = (id: string, code: string) => ({ id, code, nameEn: code });
    const lines = buildRevaluationLines(exposure, {
      ar: null,
      ap: ref("ap", "2010"),
      gain: ref("gain", "4091"),
      loss: ref("loss", "5141"),
      banks: new Map(),
    });
    const ap = lines.find((l) => l.accountCode === "2010")!;
    expect(ap.debitFils).toBe(550);
    expect(ap.creditFils).toBe(0);
  });
});
