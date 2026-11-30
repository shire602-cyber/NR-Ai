/**
 * T-089: which VAT workpaper feeds the Evidence Center. Time is frozen on 2 Jan 2027, so the
 * company's current VAT period (Quarterly, start month 1) is Jan-Mar 2027 while the Oct-Dec 2026
 * workpaper is the one being filed (due 28 Jan).
 *
 * - The timeline entry, the score and vat:no-workpaper follow the newest workpaper.
 * - The VAT proof rows come from the workpaper for the engine period when there is one; otherwise
 *   from the newest workpaper, with its own period labelled on each row.
 */
import ExcelJS from "exceljs";
import { unzipSync } from "fflate";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();
let restore: () => void;
beforeAll(() => {
  restore = freezeTime("2027-01-02T08:00:00Z");
});
afterAll(() => restore());

function vatTenant() {
  return h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
}

async function workpaperWithApprovedSale(
  t: Tenant,
  periodStart: string,
  periodEnd: string,
  documentDate: string,
  invoiceNumber: string
) {
  const base = `/api/companies/${t.company.id}/vat-workpapers`;
  const wp = await t.as.post(base, { periodStart, periodEnd });
  expect(wp.status, wp.text).toBe(201);
  const created = await t.as.post(`${base}/${wp.body.id}/rows`, {
    rowCategory: "standard_sale",
    invoiceNumber,
    documentDate,
    emirate: "dubai",
    taxableAmount: 1000,
    vatAmount: 50,
  });
  expect(created.status, created.text).toBe(201);
  await h.sql(`UPDATE vat_workpaper_rows SET status = 'approved' WHERE workpaper_id = $1`, [
    wp.body.id,
  ]);
  return { id: wp.body.id as string, rowId: created.body.id as string };
}

async function center(t: Tenant) {
  const { buildEvidenceCenter } = await import("../../server/services/evidence-center.service");
  return buildEvidenceCenter(t.company.id);
}

describe("T-089 evidence center workpaper selection", () => {
  it("rollover: only the previous period's workpaper exists, it still drives timeline and proof rows", async () => {
    const t = await vatTenant();
    const prev = await workpaperWithApprovedSale(
      t,
      "2026-10-01",
      "2026-12-31",
      "2026-11-10",
      "INV-PREV"
    );
    const c = await center(t);

    expect(c.period.vatStart).toBe("2027-01-01");
    expect(c.missingEvidence.some((i) => i.id === "vat:no-workpaper")).toBe(false);
    expect(c.filingTimeline.some((i) => i.id === `vat-workpaper:${prev.id}`)).toBe(true);
    const line = c.proofDrilldowns.find((l) => l.id === `vat-output:${prev.rowId}`);
    expect(line, "previous-period row is still evidence").toBeTruthy();
    expect(line?.workpaperPeriod).toEqual({ start: "2026-10-01", end: "2026-12-31" });
  });

  it("T-097: the workbook Proof Index and the bundle manifest carry the workpaper period", async () => {
    const t = await vatTenant();
    await workpaperWithApprovedSale(t, "2026-10-01", "2026-12-31", "2026-11-10", "INV-PREV");
    const c = await center(t);
    const svc = await import("../../server/services/evidence-center.service");

    const workbook = new ExcelJS.Workbook();
    await workbook.xlsx.load((await svc.buildEvidenceRefundPackWorkbook(c)) as never);
    const sheet = workbook.getWorksheet("Proof Index")!;
    const headers = (sheet.getRow(1).values as unknown[]).map(String);
    const col = headers.indexOf("Workpaper period");
    expect(col, "Workpaper period column").toBeGreaterThan(0);
    expect(sheet.getRow(2).getCell(col).text).toBe("2026-10-01 - 2026-12-31");

    const files = unzipSync(new Uint8Array(await svc.buildEvidenceRefundPackZip(c)));
    const manifest = JSON.parse(Buffer.from(files["manifest.json"]).toString("utf8"));
    const entry = manifest.sourceEvidence.find(
      (e: { workpaperPeriod: unknown }) => e.workpaperPeriod
    );
    expect(entry?.workpaperPeriod).toEqual({ start: "2026-10-01", end: "2026-12-31" });
  });

  it("no workpaper at all raises vat:no-workpaper", async () => {
    const t = await vatTenant();
    const c = await center(t);
    expect(c.missingEvidence.some((i) => i.id === "vat:no-workpaper")).toBe(true);
    expect(c.filingTimeline.some((i) => i.id.startsWith("vat-workpaper:"))).toBe(false);
  });

  it("current and previous workpapers: proof rows come from the current period, unlabelled", async () => {
    const t = await vatTenant();
    const prev = await workpaperWithApprovedSale(
      t,
      "2026-10-01",
      "2026-12-31",
      "2026-11-10",
      "INV-PREV"
    );
    const cur = await workpaperWithApprovedSale(
      t,
      "2027-01-01",
      "2027-03-31",
      "2027-01-01",
      "INV-CUR"
    );
    const c = await center(t);

    const ids = c.proofDrilldowns.map((l) => l.id);
    expect(ids).toContain(`vat-output:${cur.rowId}`);
    expect(ids).not.toContain(`vat-output:${prev.rowId}`);
    expect(
      c.proofDrilldowns.find((l) => l.id === `vat-output:${cur.rowId}`)?.workpaperPeriod
    ).toBeUndefined();
    expect(c.filingTimeline.some((i) => i.id === `vat-workpaper:${cur.id}`)).toBe(true);
  });
});
