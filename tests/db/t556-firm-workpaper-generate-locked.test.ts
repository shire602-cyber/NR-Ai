/**
 * T-556: generating the VAT return from a workpaper must work after the quarter is closed
 * (T-553 did the same for the customer path). The generator only writes vat_returns and
 * vat_workpapers rows and posts no journal; row edits stay refused in a locked period.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const FROM = "2026-07-01";
const TO = "2026-09-30";

async function preparedWorkpaper() {
  const t = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
  const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Acme LLC",
    date: "2026-08-10",
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Std", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  expect((await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" })).status).toBe(
    200
  );
  const wp = await t.as.post(`/api/companies/${t.company.id}/vat-workpapers`, {
    periodStart: FROM,
    periodEnd: TO,
  });
  expect(wp.status, wp.text).toBe(201);
  const base = `/api/companies/${t.company.id}/vat-workpapers/${wp.body.id}`;
  const prepared = await t.as.patch(`${base}/status`, { status: "prepared" });
  expect(prepared.status, prepared.text).toBe(200);
  return { t, base };
}

/** period_end is stored at 23:59:59.999Z (the next UAE day), so lock through the next month. */
async function hardLock(t: { company: { id: string }; user: { id: string } }, through: string) {
  const { lockPeriod } = await import("../../server/services/month-end.service");
  await lockPeriod(t.company.id, through, t.user.id, { lockType: "hard", lockScope: "through" });
}

describe("T-556 workpaper return generation in a closed period", () => {
  it("generates the return after a hard lock through the following month end", async () => {
    const { t, base } = await preparedWorkpaper();
    await hardLock(t, "2026-10-31");
    const gen = await t.as.post(`${base}/generate-return`, {});
    expect(gen.status, gen.text).toBe(200);
    expect(gen.body.vatReturn.status).toBe("pending_review");
    expect(gen.body.workpaper.generatedVatReturnId).toBe(gen.body.vatReturn.id);
  });

  it("generates the return after a hard lock through exactly the quarter end", async () => {
    const { t, base } = await preparedWorkpaper();
    await hardLock(t, TO);
    const gen = await t.as.post(`${base}/generate-return`, {});
    expect(gen.status, gen.text).toBe(200);
  });

  it("generation posts no journal entry", async () => {
    const { t, base } = await preparedWorkpaper();
    const count = async () =>
      (
        await h.sql<{ n: string }>(
          `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1`,
          [t.company.id]
        )
      )[0].n;
    const before = await count();
    await hardLock(t, "2026-10-31");
    expect((await t.as.post(`${base}/generate-return`, {})).status).toBe(200);
    expect(await count()).toBe(before);
  });

  it("still refuses a workpaper row edit in the locked period", async () => {
    const { t, base } = await preparedWorkpaper();
    await hardLock(t, "2026-10-31");
    const row = await t.as.post(`${base}/rows`, {
      rowCategory: "standard_sale",
      invoiceNumber: "WP-LOCK-1",
      documentDate: "2026-08-15",
      emirate: "dubai",
      taxableAmount: 100,
      vatAmount: 5,
    });
    expect(row.status, row.text).toBe(403);
    expect(row.body.code).toBe("PERIOD_LOCKED");
  });
});
