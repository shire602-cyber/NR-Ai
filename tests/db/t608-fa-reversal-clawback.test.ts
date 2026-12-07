/**
 * T-608: a fixed-asset capitalisation with input VAT reversed in a later period (after the
 * original period is locked) keeps the original in its own period and claws the VAT back, as a
 * negative Box 9 delta, in the reversal's period.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness } from "./harness";

const h = useHarness();

const COMPANY = {
  trn_vat_number: "100000000000003",
  emirate: "dubai",
  vat_filing_frequency: "Quarterly",
  vat_period_start_month: 1,
};
const Q1 = { from: "2026-01-01", to: "2026-03-31" };
const Q2 = { from: "2026-04-01", to: "2026-06-30" };

async function acquire(t: Awaited<ReturnType<typeof h.createTenant>>) {
  const bank = await accountByCode(t, "1020");
  const a = await t.as.post(`/api/companies/${t.company.id}/fixed-assets`, {
    assetName: "Server",
    category: "Computer Equipment",
    purchaseDate: "2026-02-10",
    purchaseCost: 20000,
    usefulLifeYears: 4,
    paymentAccountId: bank.id,
    inputVat: 1000,
  });
  expect(a.status, a.text).toBe(201);
  const rows = await h.sql<{ capitalization_entry_id: string }>(
    `SELECT capitalization_entry_id FROM fixed_assets WHERE company_id = $1`,
    [t.company.id]
  );
  return rows[0].capitalization_entry_id;
}

describe("T-608 fixed-asset acquisition reversal clawback", () => {
  it("keeps Q1 input VAT and shows a negative delta in Q2 after Q1 is locked", async () => {
    const t = await h.createTenant({ companyColumns: COMPANY });
    const entryId = await acquire(t);
    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, Q1.to, t.user.id);
    const { reverseEntry } = await import("../../server/ledger");
    await reverseEntry(
      entryId,
      { date: "2026-04-10", reason: "Asset returned" },
      { actorId: t.user.id, companyId: t.company.id }
    );
    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const q1 = await computeVat201({ companyId: t.company.id, ...Q1, allowIncomplete: true });
    expect(q1.boxes.box9ExpensesAmount).toBe(20000);
    expect(q1.boxes.box9ExpensesVat).toBe(1000);
    expect(q1.boxes.box9ExpensesAdj).toBe(0);
    expect(q1.reconciliation.unexplainedInputFils).toBe(0);
    const q2 = await computeVat201({ companyId: t.company.id, ...Q2, allowIncomplete: true });
    expect(q2.boxes.box9ExpensesAmount).toBe(-20000);
    expect(q2.boxes.box9ExpensesVat).toBe(-1000);
    expect(q2.boxes.box9ExpensesAdj).toBe(0);
    expect(q2.reconciliation.unexplainedInputFils).toBe(0);
  });

  it("pulls the acquisition into a VAT workpaper once; a re-pull adds no row", async () => {
    const t = await h.createTenant({ companyColumns: COMPANY });
    await acquire(t);
    const base = `/api/companies/${t.company.id}`;
    const wp = await t.as.post(`${base}/vat-workpapers`, {
      periodStart: Q1.from,
      periodEnd: Q1.to,
    });
    expect(wp.status, wp.text).toBe(201);
    const count = async () =>
      Number(
        (
          await h.sql<{ n: string }>(
            `SELECT count(*)::text AS n FROM vat_workpaper_rows
              WHERE workpaper_id = $1 AND source_document_id IS NOT NULL`,
            [wp.body.id]
          )
        )[0].n
      );
    const first = await t.as.post(`${base}/vat-workpapers/${wp.body.id}/pull-from-books`, {});
    expect(first.status, first.text).toBe(200);
    const afterFirst = await count();
    expect(afterFirst).toBeGreaterThan(0);
    const keys = await h.sql<{ source_document_id: string }>(
      `SELECT source_document_id FROM vat_workpaper_rows WHERE workpaper_id = $1`,
      [wp.body.id]
    );
    const asset = await h.sql<{ id: string }>(`SELECT id FROM fixed_assets WHERE company_id = $1`, [
      t.company.id,
    ]);
    // The original keeps keying on the asset id.
    expect(keys.map((k) => k.source_document_id)).toContain(asset[0].id);
    const second = await t.as.post(`${base}/vat-workpapers/${wp.body.id}/pull-from-books`, {});
    expect(second.status, second.text).toBe(200);
    expect(second.body.created).toBe(0);
    expect(await count()).toBe(afterFirst);
  });

  it("nets to zero when the capitalisation is voided in the same period", async () => {
    const t = await h.createTenant({ companyColumns: COMPANY });
    const entryId = await acquire(t);
    const { voidEntry } = await import("../../server/ledger");
    await voidEntry(entryId, { reason: "Entered in error" }, { actorId: t.user.id });
    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const q1 = await computeVat201({ companyId: t.company.id, ...Q1, allowIncomplete: true });
    expect(q1.boxes.box9ExpensesAmount).toBe(0);
    expect(q1.boxes.box9ExpensesVat).toBe(0);
    expect(q1.boxes.box9ExpensesAdj).toBe(0);
    expect(q1.counts.fixedAssetAcquisitions).toBe(1);
    expect(q1.reconciliation.unexplainedInputFils).toBe(0);
  });

  it("nets to zero when reversed in the same open period", async () => {
    const t = await h.createTenant({ companyColumns: COMPANY });
    const entryId = await acquire(t);
    const { reverseEntry } = await import("../../server/ledger");
    await reverseEntry(
      entryId,
      { date: "2026-02-20", reason: "Asset returned" },
      { actorId: t.user.id, companyId: t.company.id }
    );
    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const q1 = await computeVat201({ companyId: t.company.id, ...Q1, allowIncomplete: true });
    expect(q1.boxes.box9ExpensesAmount).toBe(0);
    expect(q1.boxes.box9ExpensesVat).toBe(0);
    expect(q1.reconciliation.unexplainedInputFils).toBe(0);
  });
});
