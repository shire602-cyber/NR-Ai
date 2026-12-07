/**
 * T-739: the cash-flow forecast's corporate-tax outflow is the dashboard's figure (one CT
 * computation: losses brought forward, interest carried forward, prior SBR cap, QFZP), not the
 * bare band calculation.
 */
import { afterAll, describe, expect, it } from "vitest";
import { freezeTime, postJournalEntry, useHarness } from "./harness";

const h = useHarness();
const restore = freezeTime("2026-11-17T08:00:00Z");
afterAll(() => restore());

describe("T-739 forecast CT outflow equals the shared CT figure", () => {
  it("400,000 losses brought forward: forecast outflow equals the dashboard liability", async () => {
    const t = await h.createTenant({ name: "T739Losses", planId: "professional" });
    await postJournalEntry(t, {
      date: "2026-03-31",
      lines: [
        { code: "1020", debit: 1_000_000 },
        { code: "4020", credit: 1_000_000 },
      ],
    });
    await h.sql(
      `INSERT INTO compliance_calendar (company_id, event_type, description, event_date, status)
       VALUES ($1, 'corporate_tax', 'CT return due', '2026-12-15T08:00:00Z', 'upcoming')`,
      [t.company.id]
    );
    await h.sql(
      `INSERT INTO ct_external_returns
         (company_id, tax_period_start, tax_period_end, total_revenue, loss_carried_forward)
       VALUES ($1, '2025-01-01', '2025-12-31', 100000, 400000)`,
      [t.company.id]
    );
    const d = await t.as.get(`/api/companies/${t.company.id}/dashboard/stats`);
    expect(d.status, d.text).toBe(200);
    const f = await t.as.get(`/api/companies/${t.company.id}/cashflow/forecast?days=90`);
    expect(f.status, f.text).toBe(200);
    const ct = f.body.items.filter((i: { kind: string }) => i.kind === "corporate_tax");
    expect(ct).toHaveLength(1);

    // The shared engine: (1,000,000 - 400,000 - 375,000) x 9% = 20,250 (the bare bands gave 56,250).
    const { ctLedgerPreview } = await import("../../server/services/corporate-tax/ledger-preview");
    const p = await ctLedgerPreview(t.company.id, "2026-01-01", "2026-11-17");
    expect(p.liability.taxPayable).toBe(20_250);
    expect(ct[0].amount).toBe(-p.liability.taxPayable);
    expect(d.body.corporateTax.estimatedLiability).toBe(p.liability.taxPayable);
  });
});
