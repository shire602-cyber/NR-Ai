/**
 * T-346: FX exposure takes a reverse-charge bill's open payable from total_amount (the single
 * settlement rule), not subtotal. total_amount nets reverse-charge VAT and withholding, so a
 * fully paid foreign reverse-charge bill with withholding must leave no exposure item.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiIso } from "../helpers/dates";

const h = useHarness();
let t: Tenant;
const daysAgo = (n: number) => dubaiIso(new Date(Date.now() - n * 86_400_000));
const base = () => `/api/companies/${t.company.id}`;
const ids: Record<string, string> = {};

async function rcBill(number: string) {
  const b = await t.as.post(`${base()}/bills`, {
    vendor_name: "Overseas SaaS Inc",
    bill_number: number,
    bill_date: daysAgo(20),
    due_date: daysAgo(5),
    currency: "USD",
    reverse_charge: true,
    withholding_amount: 10,
    line_items: [{ description: "SaaS", quantity: 1, unit_price: 100, vat_rate: 5 }],
  });
  expect(b.status, b.text).toBe(200);
  const a = await t.as.post(`/api/bills/${b.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  ids[number] = b.body.id;
  return b.body.id as string;
}

async function payBill(billId: string, amount: number) {
  const p = await t.as.post(`/api/bills/${billId}/payments`, {
    payment_date: daysAgo(10),
    amount,
  });
  expect(p.status, p.text).toBeLessThan(300);
}

beforeAll(async () => {
  t = await h.createTenant();
  const rate = await t.as.post(`${base()}/exchange-rates`, {
    fromCurrency: "USD",
    rate: 3.6725,
    effectiveDate: daysAgo(40),
  });
  expect(rate.status, rate.text).toBeLessThan(300);
  await rcBill("RC-PAID");
  await rcBill("RC-PART");
  await rcBill("RC-OPEN");
  for (const n of ["RC-PAID", "RC-PART", "RC-OPEN"]) {
    const [row] = await h.sql<{ total_amount: string }>(
      `SELECT total_amount FROM vendor_bills WHERE id = $1`,
      [ids[n]]
    );
    // 100 + 5 VAT - 5 reverse-charge VAT - 10 withholding.
    expect(Number(row.total_amount)).toBe(90);
  }
  await payBill(ids["RC-PAID"], 90);
  await payBill(ids["RC-PART"], 30);
});

describe("T-346 FX exposure: reverse-charge bill payable", () => {
  it("fully paid reverse-charge bill with withholding has no exposure item", async () => {
    const { computeFxExposure } = await import("../../server/services/fx/exposure");
    const exposure = await computeFxExposure(t.company.id, daysAgo(0));
    expect(exposure.items.find((i) => i.entityId === ids["RC-PAID"])).toBeUndefined();
  });

  it("partially paid reverse-charge bill is total_amount minus paid", async () => {
    const { computeFxExposure } = await import("../../server/services/fx/exposure");
    const exposure = await computeFxExposure(t.company.id, daysAgo(0));
    const item = exposure.items.find((i) => i.entityId === ids["RC-PART"])!;
    expect(item.kind).toBe("payable");
    expect(item.foreignFils).toBe(6000);
  });

  it("unpaid reverse-charge bill is the whole total_amount, not the subtotal", async () => {
    const { computeFxExposure } = await import("../../server/services/fx/exposure");
    const exposure = await computeFxExposure(t.company.id, daysAgo(0));
    const item = exposure.items.find((i) => i.entityId === ids["RC-OPEN"])!;
    expect(item.foreignFils).toBe(9000);
  });
});
