/**
 * T-224: unused annual leave carries forward (capped at the type's
 * carry_forward_max_days) into leave balances and the final-settlement
 * encashment default. Real app, real routes; fixed dates only.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
let t: Tenant;
let base: string;
let annualId: string;

interface Bal {
  code: string;
  accruedDays: number;
  carriedInDays: number;
  takenDays: number;
  balanceDays: number;
}

async function employee(name: string, joinDate: string) {
  const r = await t.as.post(`${base}/employees`, {
    fullName: name,
    nationality: "IN",
    joinDate,
    basicSalary: "9000.00",
    openingGratuityProvision: "0.00",
  });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string };
}

async function takeLeave(employeeId: string, startDate: string, endDate: string, days: number) {
  const r = await t.as.post(`${base}/payroll/leave-requests`, {
    employeeId,
    leaveTypeId: annualId,
    startDate,
    endDate,
    days,
  });
  expect(r.status, r.text).toBe(201);
  const d = await t.as.post(`${base}/payroll/leave-requests/${r.body.id}/decision`, {
    decision: "approve",
  });
  expect(d.status, d.text).toBe(200);
}

async function annual(employeeId: string, asOf: string): Promise<Bal> {
  const r = await t.as.get(`/api/employees/${employeeId}/leave-balances?asOf=${asOf}`);
  expect(r.status, r.text).toBe(200);
  return (r.body as Bal[]).find((b) => b.code === "annual")!;
}

beforeAll(async () => {
  t = await h.createTenant({ name: "T224" });
  base = `/api/companies/${t.company.id}`;
  // Default leave types are seeded when the first employee is created.
  await employee("Seed", "2024-01-01");
  const lt = await t.as.get(`${base}/payroll/leave-types`);
  expect(lt.status, lt.text).toBe(200);
  annualId = lt.body.find((x: { code: string }) => x.code === "annual").id;
});

describe("T-224 leave carry-forward", () => {
  it("joined 2023, no leave taken: 2.5 accrued + 15 carried (capped) = 17.5", async () => {
    const e = await employee("No Leave", "2023-03-15");
    const b = await annual(e.id, "2027-01-20");
    expect(b.accruedDays).toBe(2.5);
    expect(b.carriedInDays).toBe(15);
    expect(b.balanceDays).toBe(17.5);
  });

  it("10 days taken last year: unused stays above the cap, carry is 15", async () => {
    const e = await employee("Ten Days", "2023-03-15");
    await takeLeave(e.id, "2026-06-01", "2026-06-10", 10);
    const b = await annual(e.id, "2027-01-20");
    expect(b.carriedInDays).toBe(15);
    expect(b.balanceDays).toBe(17.5);
  });

  it("joined last year, 28 days taken in it: 30 - 28 leaves a carry of 2", async () => {
    // Joined 2026-01-01: 2026 accrues 30, carry-in 0, 28 taken -> carry 2.
    const e = await employee("Twenty Eight", "2026-01-01");
    await takeLeave(e.id, "2026-03-01", "2026-03-28", 28);
    const b = await annual(e.id, "2027-01-20");
    expect(b.carriedInDays).toBe(2);
    expect(b.balanceDays).toBe(4.5);
    // A taken-in-year approved request is not counted against the next year.
    expect(b.takenDays).toBe(0);
  });

  it("joined 2023, 40 days taken last year: carry-in 15 + 30 - 40 leaves 5", async () => {
    const e = await employee("Forty", "2023-03-15");
    await takeLeave(e.id, "2026-02-01", "2026-03-12", 40);
    const b = await annual(e.id, "2027-01-20");
    expect(b.carriedInDays).toBe(5);
    expect(b.balanceDays).toBe(7.5);
  });

  it("only approved leave counts: a pending request last year leaves the carry at the cap", async () => {
    const e = await employee("Pending", "2026-01-01");
    const r = await t.as.post(`${base}/payroll/leave-requests`, {
      employeeId: e.id,
      leaveTypeId: annualId,
      startDate: "2026-03-01",
      endDate: "2026-03-28",
      days: 28,
    });
    expect(r.status, r.text).toBe(201);
    const b = await annual(e.id, "2027-01-20");
    expect(b.carriedInDays).toBe(15);
  });

  it("final-settlement preview with blank encashment encashes the carried balance (17.5 days)", async () => {
    const e = await employee("Leaver", "2023-03-15");
    const r = await t.as.post(`${base}/payroll/settlements/preview`, {
      employeeId: e.id,
      terminationDate: "2027-01-20",
      reason: "Resignation",
    });
    expect(r.status, r.text).toBe(200);
    expect(r.body.leaveEncashmentDays).toBe(17.5);
  });
});
