/**
 * T-2015: a recurring invoice template created without a currency takes the company base
 * currency (not a literal AED); an explicit currency is kept.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const base = (t: Tenant) => `/api/companies/${t.company.id}/recurring-invoices`;

const body = (extra: Record<string, unknown> = {}) => ({
  customerName: "T2015 Customer",
  frequency: "monthly",
  startDate: "2031-01-15",
  lines: [{ description: "Retainer", quantity: 1, unitPrice: 100, vatRate: 0.05 }],
  ...extra,
});

async function storedCurrency(id: string): Promise<string> {
  const r = await h.sql<{ currency: string }>(
    `SELECT currency FROM recurring_invoices WHERE id = $1`,
    [id]
  );
  return r[0].currency;
}

describe("[T-2015] recurring template currency defaults to the company base currency", () => {
  it("a USD-base company with no currency gets USD", async () => {
    const t = await h.createTenant({ name: "T2015-usd" });
    await h.sql(`UPDATE companies SET base_currency = 'USD' WHERE id = $1`, [t.company.id]);
    const res = await t.as.post(base(t), body());
    expect(res.status, res.text).toBe(200);
    expect(res.body.currency).toBe("USD");
    expect(await storedCurrency(res.body.id)).toBe("USD");
  });

  it("an AED-base company with no currency gets AED", async () => {
    const t = await h.createTenant({ name: "T2015-aed" });
    await h.sql(`UPDATE companies SET base_currency = 'AED' WHERE id = $1`, [t.company.id]);
    const res = await t.as.post(base(t), body());
    expect(res.status, res.text).toBe(200);
    expect(res.body.currency).toBe("AED");
    expect(await storedCurrency(res.body.id)).toBe("AED");
  });

  it("PATCH of another field leaves the stored currency alone", async () => {
    const t = await h.createTenant({ name: "T2015-patch" });
    await h.sql(`UPDATE companies SET base_currency = 'USD' WHERE id = $1`, [t.company.id]);
    const created = await t.as.post(base(t), body({ currency: "EUR" }));
    expect(created.status, created.text).toBe(200);
    const res = await t.as.patch(`/api/recurring-invoices/${created.body.id}`, {
      customerName: "T2015 Renamed",
    });
    expect(res.status, res.text).toBe(200);
    expect(await storedCurrency(created.body.id)).toBe("EUR");
  });

  it("an explicit currency is kept, whatever the base", async () => {
    const t = await h.createTenant({ name: "T2015-exp" });
    await h.sql(`UPDATE companies SET base_currency = 'USD' WHERE id = $1`, [t.company.id]);
    const res = await t.as.post(base(t), body({ currency: "EUR" }));
    expect(res.status, res.text).toBe(200);
    expect(res.body.currency).toBe("EUR");
    expect(await storedCurrency(res.body.id)).toBe("EUR");
  });
});
