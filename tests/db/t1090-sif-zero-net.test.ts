/**
 * T-1090: an employee paid exactly zero (net salary + expense reimbursement) is left out of the WPS
 * SIF with a visible warning; a negative net is still refused; a run where everyone is zero has no
 * employees to file; an expense-only employee (net 0 + reimbursement) is paid and stays in.
 */
import { describe, expect, it } from "vitest";
import { parseSif } from "../../server/services/wps-sif.service";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

/** A valid UAE IBAN (ISO 13616 mod-97 check digits) for account number `n`. */
function aeIban(n: number): string {
  const bban = `033${String(n).padStart(16, "0")}`;
  const check = 98n - (BigInt(`${bban}101400`) % 97n);
  return `AE${String(check).padStart(2, "0")}${bban}`;
}

async function setup(name: string) {
  const t = await h.createTenant({ name });
  const base = `/api/companies/${t.company.id}`;
  const wps = await t.as.put(`${base}/payroll/wps-settings`, {
    mohreEstablishmentId: "1000000000123",
    wpsEmployerRoutingCode: "600310101",
  });
  expect(wps.status, wps.text).toBe(200);
  const ids: Record<string, string> = {};
  let n = 0;
  for (const [fullName, basic] of [
    ["Aisha Paid", "5000.00"],
    ["Zara Zero", "0.00"],
    ["Cara Paid", "3000.00"],
  ] as const) {
    const r = await t.as.post(`${base}/employees`, {
      fullName,
      nationality: "IN",
      joinDate: "2024-01-01",
      basicSalary: basic,
      openingGratuityProvision: "0.00",
    });
    expect(r.status, r.text).toBe(201);
    ids[fullName] = r.body.id as string;
    // Zara has no payment details at all: an omitted employee skips the identifier checks.
    if (fullName !== "Zara Zero") {
      await h.sql(
        `UPDATE employees SET mol_person_id = $2, routing_code = '600310101', iban = $3 WHERE id = $1`,
        [r.body.id, `1001234567890${++n}`, aeIban(n)]
      );
    }
  }
  const run = await t.as.post(`${base}/payroll-runs`, { periodMonth: 3, periodYear: 2026 });
  expect(run.status, run.text).toBe(201);
  const calc = await t.as.post(`/api/payroll-runs/${run.body.id}/calculate`, {});
  expect(calc.status, calc.text).toBe(200);
  return { t, base, ids, runId: run.body.id as string };
}

const setItem = (runId: string, employeeId: string, net: string, expense = "0.00") =>
  h.sql(
    `UPDATE payroll_items SET net_salary = $3, expense_reimbursement = $4
      WHERE payroll_run_id = $1 AND employee_id = $2`,
    [runId, employeeId, net, expense]
  );

async function sif(t: Tenant, runId: string) {
  return t.as.get(`/api/payroll-runs/${runId}/generate-sif`);
}

describe("T-1090 WPS SIF and employees paid exactly zero", () => {
  it("leaves the zero-net employee out, names them, and keeps the SCR consistent", async () => {
    const { t, runId, ids } = await setup("T1090One");
    const pre = await t.as.get(`/api/payroll-runs/${runId}/sif-prevalidation`);
    expect(pre.status, pre.text).toBe(200);
    expect(pre.body.ready).toBe(true);
    expect(pre.body.omitted).toEqual([{ employeeId: ids["Zara Zero"], employeeName: "Zara Zero" }]);

    expect((await t.as.post(`/api/payroll-runs/${runId}/generate-sif`, {})).status).toBe(204);
    const file = await sif(t, runId);
    expect(file.status, file.text).toBe(200);
    const parsed = parseSif(file.text);
    expect(parsed.valid, JSON.stringify(parsed.errors)).toBe(true);
    expect(parsed.edrs.length).toBe(2);
    expect(parsed.scr?.edrCount).toBe(2);
    expect(parsed.scr?.totalFils).toBe(
      parsed.edrs.reduce((s, e) => s + e.fixedFils + e.variableFils, 0)
    );
    expect(parsed.scr?.totalFils).toBeGreaterThan(0);

    // A later pre-validation (the stored file is downloaded unchanged) still lists them.
    const again = await t.as.get(`/api/payroll-runs/${runId}/sif-prevalidation`);
    expect(again.body.omitted.map((o: { employeeName: string }) => o.employeeName)).toEqual([
      "Zara Zero",
    ]);
  });

  it("refuses a run where every employee is zero", async () => {
    const { t, runId, ids } = await setup("T1090All");
    for (const id of Object.values(ids)) await setItem(runId, id, "0.00");
    const res = await sif(t, runId);
    expect(res.status).toBe(422);
    expect(res.body.code).toBe("SIF_PREVALIDATION_FAILED");
    expect(res.body.details.issues.map((i: { field: string }) => i.field)).toContain("lines");
    const pre = await t.as.get(`/api/payroll-runs/${runId}/sif-prevalidation`);
    expect(pre.body.ready).toBe(false);
    expect(pre.body.omitted.length).toBe(3);
  });

  it("still refuses a negative net", async () => {
    const { t, runId, ids } = await setup("T1090Neg");
    await setItem(runId, ids["Aisha Paid"], "-1.00");
    const res = await sif(t, runId);
    expect(res.status).toBe(422);
    const issue = res.body.details.issues.find((i: { field: string }) => i.field === "netSalary");
    expect(issue.employeeId).toBe(ids["Aisha Paid"]);
  });

  it("keeps an expense-only employee (net 0 + reimbursement) in the file", async () => {
    const { t, runId, ids } = await setup("T1090Expense");
    await setItem(runId, ids["Zara Zero"], "0.00", "500.00");
    await h.sql(
      `UPDATE employees SET mol_person_id = '10012345678909', routing_code = '600310101', iban = $2 WHERE id = $1`,
      [ids["Zara Zero"], aeIban(9)]
    );
    const pre = await t.as.get(`/api/payroll-runs/${runId}/sif-prevalidation`);
    expect(pre.body.omitted).toEqual([]);
    const file = await sif(t, runId);
    expect(file.status, file.text).toBe(200);
    const parsed = parseSif(file.text);
    expect(parsed.valid, JSON.stringify(parsed.errors)).toBe(true);
    expect(parsed.edrs.length).toBe(3);
    expect(parsed.edrs.some((e) => e.fixedFils + e.variableFils === 50_000)).toBe(true);
  });
});
