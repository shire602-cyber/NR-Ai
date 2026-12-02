/**
 * T-238: the compliance calendar and the e-invoicing scope route use one band rule
 * (stored band, then CT profile band, then latest CT return revenue, else unset).
 */
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();
let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

type Row = Record<string, string>;

async function calendarRows(t: Tenant): Promise<Row[]> {
  for (const year of [2026, 2027]) {
    const gen = await t.as.post(`/api/companies/${t.company.id}/compliance-calendar/generate`, {
      year,
    });
    expect(gen.status, gen.text).toBe(200);
  }
  const list = await t.as.get(
    `/api/companies/${t.company.id}/compliance-calendar?from=2026-01-01&to=2027-12-31&generate=false`
  );
  expect(list.status, list.text).toBe(200);
  return (list.body as Row[]).filter((r) => r.obligationType === "einvoicing_milestone");
}

async function scopeOf(t: Tenant) {
  const s = await t.as.get(`/api/companies/${t.company.id}/einvoicing/settings`);
  expect(s.status, s.text).toBe(200);
  return s.body.scope as {
    band: string | null;
    bandSource: string;
    goLiveDate: string | null;
    appointAspBy: string | null;
  };
}

describe("T-238 calendar e-invoicing band", () => {
  it("an unset company has no milestones and the route band is null", async () => {
    restore = freezeTime("2026-12-02T08:00:00Z");
    const t = await h.createTenant({ name: "T238unset" });
    expect(await calendarRows(t)).toEqual([]);
    expect(await scopeOf(t)).toMatchObject({ band: null, bandSource: "unset" });
  });

  it("CT profile ge_50m with no stored band: calendar 2027-01-01, route large/ct_profile", async () => {
    restore = freezeTime("2026-12-02T08:00:00Z");
    const t = await h.createTenant({ name: "T238profile" });
    await h.sql(
      `INSERT INTO ct_company_profiles (company_id, einvoicing_revenue_band) VALUES ($1, 'ge_50m')`,
      [t.company.id]
    );
    const route = await scopeOf(t);
    expect(route).toMatchObject({ band: "large", bandSource: "ct_profile" });
    const rows = await calendarRows(t);
    const golive = rows.filter((r) => r.dueDate === route.goLiveDate);
    expect(route.goLiveDate).toBe("2027-01-01");
    expect(golive).toHaveLength(1);
    expect(rows.some((r) => r.dueDate === route.appointAspBy)).toBe(true);
  });

  it("calendar dates equal the route dates for stored, ct_profile and ct_revenue", async () => {
    restore = freezeTime("2026-12-02T08:00:00Z");
    const stored = await h.createTenant({
      name: "T238stored",
      companyColumns: { einvoice_turnover_band: "standard" },
    });
    const profile = await h.createTenant({ name: "T238p2" });
    await h.sql(
      `INSERT INTO ct_company_profiles (company_id, einvoicing_revenue_band) VALUES ($1, 'lt_50m')`,
      [profile.company.id]
    );
    const revenue = await h.createTenant({ name: "T238rev" });
    await h.sql(
      `INSERT INTO corporate_tax_returns (company_id, tax_period_start, tax_period_end, total_revenue, status)
       VALUES ($1, '2025-01-01', '2025-12-31', 75000000, 'draft')`,
      [revenue.company.id]
    );
    const expected: Array<[Tenant, string, string]> = [
      [stored, "standard", "stored"],
      [profile, "standard", "ct_profile"],
      [revenue, "large", "ct_revenue"],
    ];
    for (const [t, band, source] of expected) {
      const route = await scopeOf(t);
      expect(route).toMatchObject({ band, bandSource: source });
      const dates = (await calendarRows(t)).map((r) => r.dueDate).sort();
      expect(dates).toEqual([route.appointAspBy, route.goLiveDate].sort());
    }
  });
});
