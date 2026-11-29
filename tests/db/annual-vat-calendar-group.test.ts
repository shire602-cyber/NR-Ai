/**
 * Follow-up to #282: the compliance calendar, /api/deadlines and the migration cut-over check use
 * the same VAT stagger as the filing route (NR group month for a grouped client; "Annually"
 * files quarterly).
 */
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();
let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

// NR group 2 (Feb / May / Aug / Nov) client name from the firm's VAT group list.
const GROUP_2_CLIENT = "Noble Gate General Trading";
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const cols = (freq: string, month: number) => ({
  trn_vat_number: "100000000000003",
  vat_filing_frequency: freq,
  vat_period_start_month: month,
  created_at: "2025-01-01T00:00:00Z",
});

describe("compliance calendar VAT stagger", () => {
  it("a grouped NR client whose stored month differs gets the group stagger and matching keys", async () => {
    restore = freezeTime("2026-06-01T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols("Quarterly", 1) });
    await h.sql(`UPDATE companies SET name = $2, company_type = 'client' WHERE id = $1`, [
      t.company.id,
      GROUP_2_CLIENT,
    ]);
    // File the Feb-Apr 2026 return through the filing route (group stagger).
    const gen = await t.as.post(`${base(t)}/vat-returns/generate`, {
      periodStart: "2026-02-01",
      periodEnd: "2026-04-30",
    });
    expect(gen.status, gen.text).toBe(201);
    const sub = await t.as.post(`/api/vat-returns/${gen.body.id}/submit`, {
      ftaReferenceNumber: "FTA-1",
    });
    expect(sub.status, sub.text).toBe(200);

    const g = await t.as.post(`${base(t)}/compliance-calendar/generate`, { year: 2026 });
    expect(g.status, g.text).toBe(200);
    const list = await t.as.get(
      `${base(t)}/compliance-calendar?from=2026-01-01&to=2026-12-31&generate=false`
    );
    const vat = (list.body as Array<Record<string, any>>).filter(
      (r) => r.obligationType === "vat_return"
    );
    expect(vat.map((r) => r.periodEnd)).toEqual([
      "2026-01-31",
      "2026-04-30",
      "2026-07-31",
      "2026-10-31",
    ]);
    expect(vat.map((r) => r.dueDate)).toEqual([
      "2026-02-28",
      "2026-05-28",
      "2026-08-28",
      "2026-11-28",
    ]);
    const filed = vat.find((r) => r.obligationKey === "vat:2026-04-30")!;
    expect(filed.status).toBe("completed");
  });

  it("an Annually company shows quarterly VAT deadlines in the calendar", async () => {
    restore = freezeTime("2026-06-01T08:00:00Z");
    const t = await h.createTenant({ companyColumns: cols("Annually", 1) });
    await t.as.post(`${base(t)}/compliance-calendar/generate`, { year: 2026 });
    const list = await t.as.get(
      `${base(t)}/compliance-calendar?from=2026-01-01&to=2026-12-31&generate=false`
    );
    const vat = (list.body as Array<Record<string, any>>).filter(
      (r) => r.obligationType === "vat_return"
    );
    expect(vat.map((r) => r.dueDate)).toEqual([
      "2026-01-28",
      "2026-04-28",
      "2026-07-28",
      "2026-10-28",
    ]);
  });
});

describe("/api/deadlines VAT entry", () => {
  async function vatDue(t: Tenant): Promise<string> {
    const r = await t.as.get(`/api/deadlines?companyId=${t.company.id}`);
    expect(r.status, r.text).toBe(200);
    const row = (r.body as Array<Record<string, any>>).find((d) => d.type === "vat_return")!;
    return String(row.dueDate).slice(0, 10);
  }

  it("follows the period, the stagger and the Dubai day", async () => {
    restore = freezeTime("2026-01-10T08:00:00Z");
    const q = await h.createTenant({ companyColumns: cols("Quarterly", 1) });
    expect(await vatDue(q)).toBe("2026-01-28");
    const annual = await h.createTenant({ companyColumns: cols("Annually", 1) });
    expect(await vatDue(annual)).toBe("2026-01-28");
    const staggered = await h.createTenant({ companyColumns: cols("Quarterly", 2) });
    expect(await vatDue(staggered)).toBe("2026-02-28");
    const monthly = await h.createTenant({ companyColumns: cols("Monthly", 1) });
    expect(await vatDue(monthly)).toBe("2026-01-28");
    const grouped = await h.createTenant({ companyColumns: cols("Quarterly", 1) });
    await h.sql(`UPDATE companies SET name = $2, company_type = 'client' WHERE id = $1`, [
      grouped.company.id,
      GROUP_2_CLIENT,
    ]);
    expect(await vatDue(grouped)).toBe("2026-02-28");
  });
});

describe("migration cut-over isVatPeriodEnd", () => {
  it("treats Annually as quarterly and uses the group month for a grouped client", async () => {
    // Imported after the harness has pointed the app at the test database.
    const { isVatPeriodEnd } = await import("../../server/services/migration-import");
    const annual = await h.createTenant({ companyColumns: cols("Annually", 1) });
    expect(await isVatPeriodEnd(annual.company.id, "2026-03-31")).toBe(true);
    expect(await isVatPeriodEnd(annual.company.id, "2026-02-28")).toBe(false);
    expect(await isVatPeriodEnd(annual.company.id, "2026-12-31")).toBe(true);
    const grouped = await h.createTenant({ companyColumns: cols("Quarterly", 1) });
    await h.sql(`UPDATE companies SET name = $2, company_type = 'client' WHERE id = $1`, [
      grouped.company.id,
      GROUP_2_CLIENT,
    ]);
    expect(await isVatPeriodEnd(grouped.company.id, "2026-04-30")).toBe(true);
    expect(await isVatPeriodEnd(grouped.company.id, "2026-03-31")).toBe(false);
  });
});
