/**
 * T-492: unpaying a payroll run reopens only the claims that run actually paid. A claim that is
 * merely linked by payroll_run_id but was settled by its own live expense_claim_payment entry
 * stays paid.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const item = {
  expense_date: "2026-01-10",
  category: "Travel",
  description: "Taxi to client",
  amount: 100,
  vat_amount: 5,
  has_tax_invoice: true,
};

async function approved(t: Tenant): Promise<string> {
  const c = await t.as.post(`/api/companies/${t.company.id}/expense-claims`, {
    title: "Travel",
    items: [item],
  });
  expect(c.status, c.text).toBe(200);
  expect((await t.as.post(`/api/expense-claims/${c.body.id}/submit`, {})).status).toBe(200);
  expect((await t.as.post(`/api/expense-claims/${c.body.id}/approve`, {})).status).toBe(200);
  return c.body.id as string;
}

const status = async (id: string) =>
  (await h.sql<{ status: string }>(`SELECT status FROM expense_claims WHERE id = $1`, [id]))[0]
    .status;

describe("T-492 reopenRunClaims", () => {
  it("reopens the claim the run paid, not a claim only linked to the run", async () => {
    const t = await h.createTenant({ name: "ReopenRun" });
    const emp = await t.as.post(`/api/companies/${t.company.id}/employees`, {
      fullName: "Rahul Nair",
      nationality: "IN",
      joinDate: "2018-01-01",
      basicSalary: "10000.00",
      housingAllowance: "3000.00",
      openingGratuityProvision: "0.00",
      molPersonId: "10012345678902",
      routingCode: "602620101",
      iban: "AE690260001015123456701",
      email: t.user.email,
    });
    expect(emp.status, emp.text).toBe(201);
    const viaPayroll = await approved(t);
    const q = await t.as.post(`/api/expense-claims/${viaPayroll}/payroll-reimbursement`, {
      enabled: true,
    });
    expect(q.status, q.text).toBe(200);
    const run = await t.as.post(`/api/companies/${t.company.id}/payroll-runs`, {
      periodMonth: 1,
      periodYear: 2026,
    });
    expect(run.status, run.text).toBe(201);
    const runId = run.body.id as string;
    expect((await t.as.post(`/api/payroll-runs/${runId}/calculate`, {})).status).toBe(200);
    expect((await t.as.post(`/api/payroll-runs/${runId}/approve`, {})).status).toBe(200);
    const bank = (
      await h.sql<{ id: string }>(
        `SELECT id FROM accounts WHERE company_id = $1 AND code = '1020'`,
        [t.company.id]
      )
    )[0];
    const pay = await t.as.post(`/api/payroll-runs/${runId}/pay`, {
      paymentAccountId: bank.id,
      paymentDate: "2026-02-03",
    });
    expect(pay.status, pay.text).toBe(200);
    expect(await status(viaPayroll)).toBe("paid");

    // A second claim settled on its own (live expense_claim_payment entry), then linked to the run.
    const manual = await approved(t);
    const mp = await t.as.post(`/api/expense-claims/${manual}/mark-paid`, {});
    expect(mp.status, mp.text).toBe(200);
    await h.sql(`UPDATE expense_claims SET payroll_run_id = $2, employee_id = $3 WHERE id = $1`, [
      manual,
      runId,
      emp.body.id,
    ]);

    // A third paid claim linked to the run but with no reimbursement payslip item for its employee
    // (no live payment entry either): nothing shows the run paid it.
    const stray = await approved(t);
    await h.sql(
      `UPDATE expense_claims SET status = 'paid', payroll_run_id = $2, employee_id = NULL WHERE id = $1`,
      [stray, runId]
    );

    const unpay = await t.as.post(`/api/payroll-runs/${runId}/unpay`, { reason: "Wrong bank" });
    expect(unpay.status, unpay.text).toBe(200);
    expect(await status(viaPayroll)).toBe("approved");
    expect(await status(manual)).toBe("paid");
    expect(await status(stray)).toBe("paid");
  });
});
