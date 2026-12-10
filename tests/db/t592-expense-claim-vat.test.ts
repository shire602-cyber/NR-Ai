/**
 * T-592: an approved expense claim posts Dr expense / Dr 1050 / Cr 2045 with source
 * 'expense_claim'. The VAT 201 must report its recoverable VAT as Box 9 amount (net purchase)
 * and VAT, not as a Box 9 adjustment from the "manual journal" path.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

const COMPANY = {
  trn_vat_number: "100000000000003",
  emirate: "dubai",
  vat_filing_frequency: "Quarterly",
  vat_period_start_month: 1,
};
const Q1 = { from: "2026-01-01", to: "2026-03-31" };

const claimItem = (over: Record<string, unknown> = {}) => ({
  expense_date: "2026-01-10",
  category: "Travel",
  description: "Taxi to client",
  amount: 100,
  vat_amount: 5,
  has_tax_invoice: true,
  ...over,
});

async function approvedClaim(
  t: Awaited<ReturnType<typeof h.createTenant>>,
  items: Array<Record<string, unknown>>
) {
  const c = await t.as.post(`/api/companies/${t.company.id}/expense-claims`, {
    title: "Claim",
    items,
  });
  expect(c.status, c.text).toBe(200);
  expect((await t.as.post(`/api/expense-claims/${c.body.id}/submit`, {})).status).toBe(200);
  const a = await t.as.post(`/api/expense-claims/${c.body.id}/approve`, {});
  expect(a.status, a.text).toBe(200);
  return c.body.id as string;
}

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
    const seed = await t.as.post(`/api/vat/autopilot/calculate/${t.company.id}`, {
      periodStart: "2026-01-01",
      periodEnd: "2026-03-31",
    });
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

  it("keeps the original in its own period and claws the VAT back in the reversal period", async () => {
    const t = await h.createTenant({ companyColumns: COMPANY });
    const id = await approvedClaim(t, [claimItem()]);
    // Lock Q1: the reversal is then dated today, in a later period.
    const { lockPeriod } = await import("../../server/services/month-end.service");
    await lockPeriod(t.company.id, Q1.to, t.user.id);
    const rej = await t.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "Dup" });
    expect(rej.status, rej.text).toBe(200);
    const rev = await h.sql<{ d: string }>(
      `SELECT to_char(date, 'YYYY-MM-DD') AS d FROM journal_entries
        WHERE company_id = $1 AND entry_kind = 'reversal' LIMIT 1`,
      [t.company.id]
    );
    const rd = rev[0].d;
    expect(rd > Q1.to).toBe(true);
    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const q1 = await computeVat201({ companyId: t.company.id, ...Q1, allowIncomplete: true });
    expect(q1.boxes.box9ExpensesAmount).toBe(100);
    expect(q1.boxes.box9ExpensesVat).toBe(5);
    expect(q1.reconciliation.unexplainedInputFils).toBe(0);
    const later = await computeVat201({
      companyId: t.company.id,
      from: rd.slice(0, 7) + "-01",
      to: new Date(Date.UTC(+rd.slice(0, 4), +rd.slice(5, 7), 0)).toISOString().slice(0, 10),
      allowIncomplete: true,
    });
    expect(later.boxes.box9ExpensesAmount).toBe(-100);
    expect(later.boxes.box9ExpensesVat).toBe(-5);
    expect(later.boxes.box9ExpensesAdj).toBe(0);
    expect(later.reconciliation.unexplainedInputFils).toBe(0);
  });

  it("nets a same-period reversal of an approved claim to zero", async () => {
    const t = await h.createTenant({ companyColumns: COMPANY });
    const id = await approvedClaim(t, [claimItem()]);
    const rej = await t.as.post(`/api/expense-claims/${id}/reject-approved`, { reason: "Dup" });
    expect(rej.status, rej.text).toBe(200);
    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const vat = await computeVat201({ companyId: t.company.id, ...Q1, allowIncomplete: true });
    expect(vat.boxes.box9ExpensesAmount).toBe(0);
    expect(vat.boxes.box9ExpensesVat).toBe(0);
    expect(vat.boxes.box9ExpensesAdj).toBe(0);
    expect(vat.reconciliation.unexplainedInputFils).toBe(0);
  });

  it("reports only the recoverable item of a mixed claim in Box 9", async () => {
    const t = await h.createTenant({ companyColumns: COMPANY });
    await approvedClaim(t, [
      claimItem(),
      claimItem({ category: "Meals", amount: 200, vat_amount: 10, has_tax_invoice: false }),
    ]);
    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const vat = await computeVat201({ companyId: t.company.id, ...Q1, allowIncomplete: true });
    expect(vat.boxes.box9ExpensesAmount).toBe(100);
    expect(vat.boxes.box9ExpensesVat).toBe(5);
    expect(vat.reconciliation.unexplainedInputFils).toBe(0);
  });

  it("leaves a claim dated before the VAT registration date off the return (T-748: no 1050 posted)", async () => {
    const t = await h.createTenant({
      companyColumns: { ...COMPANY, tax_registration_date: "2026-02-01" },
    });
    await approvedClaim(t, [claimItem()]);
    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const vat = await computeVat201({ companyId: t.company.id, ...Q1, allowIncomplete: true });
    expect(vat.boxes.box9ExpensesAmount).toBe(0);
    expect(vat.boxes.box9ExpensesVat).toBe(0);
    // T-748: the approval posts no Dr 1050 at all, so there is nothing stranded to warn about.
    const dr1050 = await h.sql(
      `SELECT 1 FROM journal_entries je JOIN journal_lines l ON l.entry_id = je.id
         JOIN accounts a ON a.id = l.account_id
        WHERE je.company_id = $1 AND je.source = 'expense_claim' AND a.code = '1050'`,
      [t.company.id]
    );
    expect(dr1050.length).toBe(0);
  });

  it("legacy claim approved before a registration date was recorded: Box 9 is 0 with a warning", async () => {
    const t = await h.createTenant({ companyColumns: COMPANY });
    await approvedClaim(t, [claimItem()]);
    const dr1050 = await h.sql(
      `SELECT 1 FROM journal_entries je JOIN journal_lines l ON l.entry_id = je.id
         JOIN accounts a ON a.id = l.account_id
        WHERE je.company_id = $1 AND je.source = 'expense_claim' AND a.code = '1050'`,
      [t.company.id]
    );
    expect(dr1050.length).toBeGreaterThan(0);
    await h.sql(`UPDATE companies SET tax_registration_date = '2026-02-01' WHERE id = $1`, [
      t.company.id,
    ]);
    const { computeVat201 } = await import("../../server/tax/vat-engine");
    const vat = await computeVat201({ companyId: t.company.id, ...Q1, allowIncomplete: true });
    expect(vat.boxes.box9ExpensesAmount).toBe(0);
    expect(vat.boxes.box9ExpensesVat).toBe(0);
    expect(vat.issues.some((i) => i.code === "VAT_PRE_REGISTRATION_EXCLUDED")).toBe(true);
  });
});
