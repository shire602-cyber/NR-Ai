/**
 * T-238: the calendar may remind from a derived e-invoicing band (CT profile / CT revenue), but the
 * settings screen, mandate gate and saves only ever use the stored band.
 */
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";
import { EINVOICE_TIMELINE } from "../../server/services/einvoice/scope";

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
    suggestedBand: string | null;
    bandSource: string;
    goLiveDate: string | null;
    appointAspBy: string | null;
    mandatory: boolean;
  };
}

const setProfileBand = (t: Tenant, band: string) =>
  h.sql(`INSERT INTO ct_company_profiles (company_id, einvoicing_revenue_band) VALUES ($1, $2)`, [
    t.company.id,
    band,
  ]);
const addReturn = (t: Tenant, revenue: number, status: string) =>
  h.sql(
    `INSERT INTO corporate_tax_returns (company_id, tax_period_start, tax_period_end, total_revenue, status)
     VALUES ($1, '2025-01-01', '2025-12-31', $2, $3)`,
    [t.company.id, revenue, status]
  );

describe("T-238 calendar e-invoicing band", () => {
  it("an unset company has no milestones and the route band is null", async () => {
    restore = freezeTime("2026-12-02T08:00:00Z");
    const t = await h.createTenant({ name: "T238unset" });
    expect(await calendarRows(t)).toEqual([]);
    expect(await scopeOf(t)).toMatchObject({
      band: null,
      suggestedBand: null,
      bandSource: "unset",
    });
  });

  it("a CT profile band is a suggestion: not mandatory on the screen, estimated on the calendar", async () => {
    // After 1 Jan 2027 a derived large band would be mandatory if it counted.
    restore = freezeTime("2027-02-01T08:00:00Z");
    const t = await h.createTenant({
      name: "T238profile",
      companyColumns: { einvoice_scope: "b2b" },
    });
    await setProfileBand(t, "ge_50m");
    const route = await scopeOf(t);
    expect(route).toMatchObject({
      band: null,
      suggestedBand: "large",
      bandSource: "ct_profile",
      goLiveDate: null,
      mandatory: false,
    });
    const rows = await calendarRows(t);
    const golive = rows.find((r) => r.dueDate === "2027-01-01");
    expect(golive, JSON.stringify(rows)).toBeTruthy();
    expect(golive?.title).toMatch(/estimate/i);
    expect(rows.some((r) => r.dueDate === EINVOICE_TIMELINE.large.appointAspBy)).toBe(true);
  });

  it("a stored band: calendar dates equal the route dates, no estimate wording", async () => {
    restore = freezeTime("2026-12-02T08:00:00Z");
    const t = await h.createTenant({
      name: "T238stored",
      companyColumns: { einvoice_scope: "b2b", einvoice_turnover_band: "standard" },
    });
    const route = await scopeOf(t);
    expect(route).toMatchObject({ band: "standard", suggestedBand: null, bandSource: "stored" });
    const rows = await calendarRows(t);
    expect(rows.map((r) => r.dueDate).sort()).toEqual(
      [route.appointAspBy, route.goLiveDate].sort()
    );
    expect(rows.every((r) => !/estimate/i.test(r.title))).toBe(true);
  });

  it("a filed CT return with revenue suggests a band; a draft or zero figure is unset", async () => {
    restore = freezeTime("2026-12-02T08:00:00Z");
    const filed = await h.createTenant({ name: "T238filed" });
    await addReturn(filed, 75_000_000, "filed");
    expect(await scopeOf(filed)).toMatchObject({
      band: null,
      suggestedBand: "large",
      bandSource: "ct_revenue",
    });
    const draft = await h.createTenant({ name: "T238draft" });
    await addReturn(draft, 75_000_000, "draft");
    expect(await scopeOf(draft)).toMatchObject({ suggestedBand: null, bandSource: "unset" });
    const zero = await h.createTenant({ name: "T238zero" });
    await addReturn(zero, 0, "filed");
    expect(await scopeOf(zero)).toMatchObject({ suggestedBand: null, bandSource: "unset" });
    expect(await calendarRows(draft)).toEqual([]);
  });

  it("a go-live override alone: route shows it, calendar has the go-live row only", async () => {
    restore = freezeTime("2027-02-01T08:00:00Z");
    const t = await h.createTenant({
      name: "T238override",
      companyColumns: { einvoice_scope: "b2b", einvoice_go_live_date: "2027-03-01" },
    });
    const route = await scopeOf(t);
    expect(route).toMatchObject({
      band: null,
      goLiveDate: "2027-03-01",
      appointAspBy: null,
      mandatory: false,
    });
    const rows = await calendarRows(t);
    expect(rows.map((r) => r.dueDate)).toEqual(["2027-03-01"]);
  });

  it("T-1012: the settings GET returns the resolver's effective band and its source", async () => {
    restore = freezeTime("2026-12-02T08:00:00Z");
    const get = async (t: Tenant) =>
      (await t.as.get(`/api/companies/${t.company.id}/einvoicing/settings`)).body;
    const unset = await h.createTenant({ name: "T1012unset" });
    expect(await get(unset)).toMatchObject({ effectiveBand: null, effectiveBandSource: "unset" });

    const ct = await h.createTenant({ name: "T1012ct" });
    await setProfileBand(ct, "lt_50m");
    expect(await get(ct)).toMatchObject({
      effectiveBand: "standard",
      effectiveBandSource: "ct_profile",
    });

    // A CT return revenue gives a suggestion with its own source.
    const rev = await h.createTenant({ name: "T1012rev" });
    await addReturn(rev, 60_000_000, "computed");
    expect(await get(rev)).toMatchObject({
      effectiveBand: "large",
      effectiveBandSource: "ct_revenue",
    });

    // The stored companies band wins over the CT profile band.
    await h.sql(`UPDATE companies SET einvoice_turnover_band = 'government' WHERE id = $1`, [
      ct.company.id,
    ]);
    expect(await get(ct)).toMatchObject({
      effectiveBand: "government",
      effectiveBandSource: "stored",
    });
  });

  it("a settings PUT without a band never stores the derived band", async () => {
    restore = freezeTime("2026-12-02T08:00:00Z");
    const t = await h.createTenant({ name: "T238put" });
    await setProfileBand(t, "ge_50m");
    const put = await t.as.put(`/api/companies/${t.company.id}/einvoicing/settings`, {
      einvoiceScope: "b2b",
    });
    expect(put.status, put.text).toBe(200);
    const rows = await h.sql<{ einvoice_turnover_band: string | null }>(
      `SELECT einvoice_turnover_band FROM companies WHERE id = $1`,
      [t.company.id]
    );
    expect(rows[0].einvoice_turnover_band).toBeNull();
    expect(put.body.scope).toMatchObject({ band: null, suggestedBand: "large" });
  });

  it("T-259: an amendment sharing the period end wins over the original; a draft amendment does not", async () => {
    restore = freezeTime("2026-12-02T08:00:00Z");
    const t = await h.createTenant({ name: "T259amend" });
    await addReturn(t, 60_000_000, "filed");
    const amend = (revenue: number, status: string) =>
      h.sql(
        `INSERT INTO corporate_tax_returns
           (company_id, tax_period_start, tax_period_end, total_revenue, status, amendment_number)
         VALUES ($1, '2025-01-01', '2025-12-31', $2, $3, 1)`,
        [t.company.id, revenue, status]
      );
    await amend(40_000_000, "draft");
    expect(await scopeOf(t)).toMatchObject({ suggestedBand: "large", bandSource: "ct_revenue" });
    await h.sql(`UPDATE corporate_tax_returns SET status = 'filed' WHERE company_id = $1`, [
      t.company.id,
    ]);
    const scope = await scopeOf(t);
    expect(scope.suggestedBand).toBe("standard");
  });

  it("T-254b: the amendment tiebreak does not depend on insertion order", async () => {
    restore = freezeTime("2026-12-02T08:00:00Z");
    const t = await h.createTenant({ name: "T254border" });
    const insert = (revenue: number, amendment: number) =>
      h.sql(
        `INSERT INTO corporate_tax_returns
           (company_id, tax_period_start, tax_period_end, total_revenue, status, amendment_number)
         VALUES ($1, '2025-01-01', '2025-12-31', $2, 'filed', $3)`,
        [t.company.id, revenue, amendment]
      );
    // The amendment (1) goes in first, the original (0) second: the amendment still wins.
    await insert(40_000_000, 1);
    await insert(60_000_000, 0);
    expect(await scopeOf(t)).toMatchObject({ suggestedBand: "standard", bandSource: "ct_revenue" });
  });

  describe("T-259 stale prior-year e-invoicing row", () => {
    const seedEstimateRow = (t: Tenant) =>
      h.sql(
        `INSERT INTO compliance_calendar
           (company_id, event_type, description, event_date, reminder_days, status, source,
            obligation_key, obligation_type, title_ar, legal_source)
         VALUES ($1, 'other',
                 'Appoint an accredited e-invoicing service provider - estimate; set your band in e-invoicing settings',
                 '2026-10-30', '30,14,7,1', 'upcoming', 'generated', 'einvoicing:asp',
                 'einvoicing_milestone', 'x', 'MD 243/2025')`,
        [t.company.id]
      );
    const einvoiceRows = (t: Tenant) =>
      h.sql<{ description: string; event_date: string }>(
        `SELECT description, event_date::text AS event_date FROM compliance_calendar
          WHERE company_id = $1 AND obligation_type = 'einvoicing_milestone'`,
        [t.company.id]
      );
    const regenerate = async (t: Tenant) => {
      for (const year of [2027, 2028]) {
        const gen = await t.as.post(`/api/companies/${t.company.id}/compliance-calendar/generate`, {
          year,
        });
        expect(gen.status, gen.text).toBe(200);
      }
    };

    it("is removed when the scope is set to none", async () => {
      restore = freezeTime("2027-02-01T08:00:00Z");
      const t = await h.createTenant({
        name: "T259none",
        companyColumns: { einvoice_scope: "none" },
      });
      await seedEstimateRow(t);
      expect(await einvoiceRows(t)).toHaveLength(1);
      await regenerate(t);
      expect(await einvoiceRows(t)).toEqual([]);
    });

    it("is refreshed (no longer an estimate) once the band is confirmed", async () => {
      restore = freezeTime("2027-02-01T08:00:00Z");
      const t = await h.createTenant({
        name: "T259large",
        companyColumns: { einvoice_scope: "b2b", einvoice_turnover_band: "large" },
      });
      await seedEstimateRow(t);
      await regenerate(t);
      const rows = await einvoiceRows(t);
      const asp = rows.find((r) => r.event_date.startsWith("2026-10-30"));
      expect(asp, JSON.stringify(rows)).toBeTruthy();
      expect(asp?.description).not.toMatch(/estimate/i);
    });

    const status = (t: Tenant) =>
      h.sql<{ status: string; description: string; event_date: string }>(
        `SELECT status, description, event_date::text AS event_date FROM compliance_calendar
          WHERE company_id = $1 AND obligation_type = 'einvoicing_milestone'
          ORDER BY event_date`,
        [t.company.id]
      );

    it("T-254b: a go-live row survives a later-year run unchanged", async () => {
      restore = freezeTime("2027-02-01T08:00:00Z");
      const t = await h.createTenant({
        name: "T254golive",
        companyColumns: { einvoice_scope: "b2b", einvoice_turnover_band: "large" },
      });
      const gen = (year: number) =>
        t.as.post(`/api/companies/${t.company.id}/compliance-calendar/generate`, { year });
      expect((await gen(2027)).status).toBe(200);
      const before = await status(t);
      const golive = before.find((r) => r.event_date.startsWith("2027-01-01"));
      expect(golive, JSON.stringify(before)).toBeTruthy();
      expect((await gen(2028)).status).toBe(200);
      const after = await status(t);
      expect(after.find((r) => r.event_date.startsWith("2027-01-01"))).toEqual(golive);
      expect(after).toHaveLength(before.length);
    });

    it("T-254b: a completed prior-year row is NOT refreshed (user history is kept as is)", async () => {
      // Deliberate: generateObligations skips completed and dismissed rows, so a row the user
      // closed keeps its text and date even when the spec changed.
      restore = freezeTime("2027-02-01T08:00:00Z");
      const t = await h.createTenant({
        name: "T254completed",
        companyColumns: { einvoice_scope: "b2b", einvoice_turnover_band: "large" },
      });
      await seedEstimateRow(t);
      await h.sql(`UPDATE compliance_calendar SET status = 'completed' WHERE company_id = $1`, [
        t.company.id,
      ]);
      await regenerate(t);
      const rows = await status(t);
      const asp = rows.find((r) => r.event_date.startsWith("2026-10-30"));
      expect(asp, JSON.stringify(rows)).toBeTruthy();
      expect(asp?.status).toBe("completed");
      expect(asp?.description).toMatch(/estimate/i);
    });

    it("keeps a row the user completed", async () => {
      restore = freezeTime("2027-02-01T08:00:00Z");
      const t = await h.createTenant({
        name: "T259done",
        companyColumns: { einvoice_scope: "none" },
      });
      await seedEstimateRow(t);
      await h.sql(`UPDATE compliance_calendar SET status = 'completed' WHERE company_id = $1`, [
        t.company.id,
      ]);
      await regenerate(t);
      expect(await einvoiceRows(t)).toHaveLength(1);
    });
  });
});
