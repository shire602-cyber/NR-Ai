/**
 * T-592: an approved expense claim posts Dr expense / Dr 1050 / Cr 2045 with source
 * 'expense_claim'. The VAT 201 must report its recoverable VAT as Box 9 amount (net purchase)
 * and VAT, not as a Box 9 adjustment from the "manual journal" path.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

describe("T-592 expense-claim input VAT on the VAT 201", () => {
  it("reports a 100 net + 5 VAT claim in Box 9 amount and VAT, with no adjustment", async () => {
    const t = await h.createTenant({
      companyColumns: {
        trn_vat_number: "100000000000003",
        emirate: "dubai",
        vat_filing_frequency: "Quarterly",
        vat_period_start_month: 1,
      },
    });
    const seed = await t.as.get(
      `/api/vat/autopilot/calculate/${t.company.id}?periodStart=2026-01-01&periodEnd=2026-03-31`
    );
    expect(seed.status, seed.text).toBe(200);

    const c = await t.as.post(`/api/companies/${t.company.id}/expense-claims`, {
      title: "January taxi",
      items: [
        {
          expense_date: "2026-01-10",
          category: "Travel",
          description: "Taxi to client",
          amount: 100,
          vat_amount: 5,
          has_tax_invoice: true,
        },
      ],
    });
    expect(c.status, c.text).toBe(200);
    expect((await t.as.post(`/api/expense-claims/${c.body.id}/submit`, {})).status).toBe(200);
    const a = await t.as.post(`/api/expense-claims/${c.body.id}/approve`, {});
    expect(a.status, a.text).toBe(200);

    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const vat = await computeVat201({
      companyId: t.company.id,
      from: "2026-01-01",
      to: "2026-03-31",
      allowIncomplete: true,
    });
    expect(vat.boxes.box9ExpensesAmount).toBe(100);
    expect(vat.boxes.box9ExpensesVat).toBe(5);
    expect(vat.boxes.box9ExpensesAdj).toBe(0);
    expect(vat.boxes.box11TotalVat).toBe(5);
    expect(vat.boxes.box13RecoverableTax).toBe(5);
    expect(vat.counts.expenseClaims).toBe(1);
    // The 1050 debit is a document entry now: not a manual-journal adjustment.
    expect(vat.reconciliation.unexplainedInputFils).toBe(0);
  });
});
