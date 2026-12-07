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
