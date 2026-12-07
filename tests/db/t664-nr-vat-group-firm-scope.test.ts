/**
 * T-664: the hard-coded NR client VAT-group name table applies only where it is eligible: the
 * company has an NR link in force, or no firm_client_links row at all (a legacy NR client), and it
 * is a company_type 'client'. A client another firm manages, one whose link was revoked (any
 * firm, including NR), and a 'customer' company keep their configured VAT start month. Covers the
 * VAT engine (loadVatCompany, raw SQL), the autopilot (listDueDates, raw SQL) and the compliance
 * calendar (batched helper).
 */
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();
let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

const NR_FIRM_ID = "00000000-0000-4000-8000-000000000001";
// NR group 2 (Feb / May / Aug / Nov) client name from the firm's VAT group list.
const GROUP_2_CLIENT = "Noble Gate General Trading";
const cols = {
  trn_vat_number: "100000000000003",
  vat_filing_frequency: "Quarterly",
  vat_period_start_month: 1,
  created_at: "2025-01-01T00:00:00Z",
};

async function namedClient(companyType = "client"): Promise<Tenant> {
  const t = await h.createTenant({ companyColumns: cols });
  await h.sql(`UPDATE companies SET name = $2, company_type = $3 WHERE id = $1`, [
    t.company.id,
    GROUP_2_CLIENT,
    companyType,
  ]);
  return t;
}

async function otherFirmId(): Promise<string> {
  const [firm] = await h.sql<{ id: string }>(
    `INSERT INTO firms (name, slug, status, is_nr) VALUES ($1, $2, 'active', false) RETURNING id`,
    [`Other Practice ${randomBytes(3).toString("hex")}`, `other-${randomBytes(4).toString("hex")}`]
  );
  return firm.id;
}

async function link(companyId: string, firmId: string, status: string): Promise<void> {
  await h.sql(`INSERT INTO firm_client_links (firm_id, company_id, status) VALUES ($1, $2, $3)`, [
    firmId,
    companyId,
    status,
  ]);
}

async function engineStartMonth(t: Tenant): Promise<number> {
  const { loadVatCompany } = await import("../../server/tax/vat-engine");
  return (await loadVatCompany(t.company.id)).startMonth;
}

/** Quarter-end months the autopilot lists for the company (UTC end of day). */
async function autopilotPeriodEndMonths(t: Tenant): Promise<number[]> {
  const { listDueDates } = await import("../../server/services/vat-autopilot.service");
  const views = await listDueDates([t.company.id], new Date());
  const months = views.map((v) => v.periodEnd.getUTCMonth() + 1);
  expect(months.length).toBeGreaterThan(0); // no case may pass with no periods returned
  return [...new Set(months)].sort((a, b) => a - b);
}

async function calendarPeriodEnds(t: Tenant): Promise<string[]> {
  for (const year of [2026, 2027]) {
    const r = await t.as.post(`/api/companies/${t.company.id}/compliance-calendar/generate`, {
      year,
    });
    expect(r.status, r.text).toBe(200);
  }
  const r = await t.as.get(
    `/api/companies/${t.company.id}/compliance-calendar?from=2026-01-01&to=2027-12-31`
  );
  expect(r.status, r.text).toBe(200);
  return (r.body as Array<Record<string, any>>)
    .filter((x) => x.obligationType === "vat_return")
    .map((x) => String(x.periodEnd));
}

const NR_MONTHS = [1, 4, 7, 10]; // Feb-start quarters end Jan / Apr / Jul / Oct
const OWN_MONTHS = [3, 6, 9, 12]; // Jan-start quarters end Mar / Jun / Sep / Dec

describe("T-664 NR VAT-group override is scoped to NR's own clients", () => {
  it("(legacy) a client with no firm link keeps NR's group month in engine, autopilot and calendar", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await namedClient();
    expect(await engineStartMonth(t)).toBe(2);
    for (const m of await autopilotPeriodEndMonths(t)) expect(NR_MONTHS).toContain(m);
    expect(await calendarPeriodEnds(t)).toEqual(
      expect.arrayContaining(["2026-04-30", "2026-07-31", "2026-10-31"])
    );
  });

  it("(b) a client with an NR link in force keeps NR's group month", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await namedClient();
    await link(t.company.id, NR_FIRM_ID, "active");
    expect(await engineStartMonth(t)).toBe(2);
    for (const m of await autopilotPeriodEndMonths(t)) expect(NR_MONTHS).toContain(m);
  });

  it("another firm's active client with an NR name uses its own month everywhere", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await namedClient();
    await link(t.company.id, await otherFirmId(), "active");
    expect(await engineStartMonth(t)).toBe(1);
    const months = await autopilotPeriodEndMonths(t);
    expect(months.length).toBeGreaterThan(0);
    for (const m of months) expect(OWN_MONTHS).toContain(m);
    const ends = await calendarPeriodEnds(t);
    expect(ends).toEqual(expect.arrayContaining(["2026-03-31", "2026-06-30", "2026-09-30"]));
    expect(ends).not.toContain("2026-04-30");
  });

  it("(a) a revoked other-firm link keeps the configured month", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await namedClient();
    await link(t.company.id, await otherFirmId(), "revoked");
    expect(await engineStartMonth(t)).toBe(1);
    for (const m of await autopilotPeriodEndMonths(t)) expect(OWN_MONTHS).toContain(m);
  });

  it("(c) a revoked NR link (link history) keeps the configured month", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await namedClient();
    await link(t.company.id, NR_FIRM_ID, "revoked");
    expect(await engineStartMonth(t)).toBe(1);
    const months = await autopilotPeriodEndMonths(t);
    expect(months.length).toBeGreaterThan(0);
    for (const m of months) expect(OWN_MONTHS).toContain(m);
  });

  it("(d) a customer company with an NR name keeps the configured month", async () => {
    restore = freezeTime("2026-07-05T08:00:00Z");
    const t = await namedClient("customer");
    expect(await engineStartMonth(t)).toBe(1);
    for (const m of await autopilotPeriodEndMonths(t)) expect(OWN_MONTHS).toContain(m);
  });
});
