/**
 * T-051: /cost-centers/profitability honours startDate / endDate, so the P&L by cost center
 * can be read for one period instead of all time.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness } from "./harness";

const h = useHarness();

describe("T-051 cost center profitability period", () => {
  it("filters allocated journal lines by startDate and endDate", async () => {
    const t = await h.createTenant({ planId: "enterprise" });
    const cc = await t.as.post(`/api/companies/${t.company.id}/cost-centers`, {
      code: "P1",
      name: "Period centre",
    });
    expect(cc.status, cc.text).toBe(201);
    const bank = await accountByCode(t, "1020");
    const sales = await accountByCode(t, "4010");
    const post = async (date: string, amount: number) => {
      const r = await t.as.post(`/api/companies/${t.company.id}/journal`, {
        date,
        description: "period test",
        status: "posted",
        lines: [
          { accountId: bank.id, debit: amount, credit: 0 },
          { accountId: sales.id, debit: 0, credit: amount, costCenterId: cc.body.id },
        ],
      });
      expect([200, 201], r.text).toContain(r.status);
    };
    await post("2025-03-10", 700);
    await post("2025-09-10", 300);
    const base = `/api/companies/${t.company.id}/cost-centers/profitability`;
    const all = await t.as.get(base);
    const h1 = await t.as.get(`${base}?startDate=2025-01-01&endDate=2025-06-30`);
    const h2 = await t.as.get(`${base}?startDate=2025-07-01&endDate=2025-12-31`);
    expect(all.body.totals.totalIncome).toBe(1000);
    expect(h1.body.totals.totalIncome).toBe(700);
    expect(h2.body.totals.totalIncome).toBe(300);
    expect(h1.body.periodStart).toBe("2025-01-01");
    expect(h1.body.periodEnd).toBe("2025-06-30");
  });
});
