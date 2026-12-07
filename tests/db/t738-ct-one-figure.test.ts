/**
 * T-738: the CT screen preview, the dashboard widget and the executive statement pack give one
 * corporate-tax figure. Profit 1,000,000 with 400,000 of losses brought forward from a return
 * filed outside Ticked: taxable 600,000 (the 75% cap leaves the full relief), so
 * 9% x (600,000 - 375,000) = 20,250 everywhere (not 56,250 on the bare band calculation).
 */
import { afterAll, describe, expect, it } from "vitest";
import { freezeTime, postJournalEntry, useHarness } from "./harness";

const h = useHarness();
const restore = freezeTime("2026-11-17T08:00:00Z");
afterAll(() => restore());

describe("T-738 one CT figure", () => {
  it("preview, dashboard and executive summary agree for a company with losses brought forward", async () => {
    const t = await h.createTenant({ name: "T738One" });
    const c = `/api/companies/${t.company.id}`;
    const ext = await t.as.post(`${c}/corporate-tax/external-returns`, {
      taxPeriodStart: "2025-01-01",
      taxPeriodEnd: "2025-12-31",
      totalRevenue: 500_000,
      lossCarriedForward: 400_000,
      filingReference: "EMARATAX-2025",
    });
    expect(ext.status, ext.text).toBe(201);
    await postJournalEntry(t, {
      date: "2026-03-31",
      lines: [
        { code: "1020", debit: 1_100_000 },
        { code: "4020", credit: 1_100_000 },
      ],
    });
    await postJournalEntry(t, {
      date: "2026-03-31",
      lines: [
        { code: "5020", debit: 100_000 },
        { code: "1020", credit: 100_000 },
      ],
    });

    const preview = await t.as.get(
      `${c}/corporate-tax/calculate?periodStart=2026-01-01&periodEnd=2026-11-17`
    );
    expect(preview.status, preview.text).toBe(200);
    expect(preview.body.taxPayable).toBe(20_250);

    const stats = await t.as.get(`${c}/dashboard/stats?preset=ytd`);
    expect(stats.status, stats.text).toBe(200);
    expect(stats.body.corporateTax.estimatedLiability).toBe(preview.body.taxPayable);

    const exec = await t.as.get(
      `${c}/reports/statements/executive-summary?format=json&from=2026-01-01&to=2026-11-17&asOf=2026-11-17`
    );
    expect(exec.status, exec.text).toBe(200);
    const rows = (exec.body.tables as { rows: { cells: Record<string, unknown> }[] }[]).flatMap(
      (tb) => tb.rows
    );
    const ctRow = rows.find((r) => String(r.cells.item).startsWith("Corporate tax estimate"));
    expect(ctRow?.cells.value).toBe(preview.body.taxPayable);
  });
});
