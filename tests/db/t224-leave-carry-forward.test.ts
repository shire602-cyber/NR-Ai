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

/**
 * Creates an employee. Leave tracking starts no earlier than the year the row was
 * created, so the row is backdated to `createdAt` (default: the join date) to model
 * an employee who was added to the system when they joined.
 */
async function employee(name: string, joinDate: string, createdAt: string = joinDate) {
  const r = await t.as.post(`${base}/employees`, {
    fullName: name,
    nationality: "IN",
    joinDate,
    basicSalary: "9000.00",
    openingGratuityProvision: "0.00",
  });
  expect(r.status, r.text).toBe(201);
  await h.sql(
    `UPDATE employees SET created_at = $2::timestamp, opening_gratuity_as_of = $3::date WHERE id = $1`,
    [r.body.id, `${createdAt}T08:00:00`, createdAt]
  );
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
  it("T-986: every balance row carries its accrualMethod (monthly vs none)", async () => {
    const e = await employee("Accrual Method", "2023-03-15");
    const r = await t.as.get(`/api/employees/${e.id}/leave-balances?asOf=2027-01-20`);
    expect(r.status, r.text).toBe(200);
    const rows = r.body as Array<Bal & { accrualMethod: string }>;
    expect(rows.find((b) => b.code === "annual")!.accrualMethod).toBe("monthly");
    const unpaid = rows.find((b) => b.code === "unpaid")!;
    expect(unpaid.accrualMethod).toBe("none");
    expect(unpaid.balanceDays).toBe(0);
  });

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

  it("a request spanning New Year is split across the years and counted once", async () => {
    const e = await employee("Span", "2023-03-15");
    // 22 calendar days: 12 in 2026 (20-31 Dec), 10 in 2027 (1-10 Jan).
    await takeLeave(e.id, "2026-12-20", "2027-01-10", 22);
    const end2026 = await annual(e.id, "2026-12-31");
    const jan2027 = await annual(e.id, "2027-01-20");
    expect(end2026.takenDays).toBe(12);
    expect(jan2027.takenDays).toBe(10);
    expect(end2026.takenDays + jan2027.takenDays).toBe(22);
    // 2026: 30 + 15 carry-in - 12 = 33 -> carry 15. 2027: 2.5 + 15 - 10 = 7.5.
    expect(jan2027.carriedInDays).toBe(15);
    expect(jan2027.balanceDays).toBe(7.5);
  });

  it("a mid-year join in the first year carries only what was accrued", async () => {
    // 2025: 1 Oct - 31 Dec = 3 months = 7.5 days, carried into 2026.
    const e = await employee("Midyear", "2025-10-01");
    const b = await annual(e.id, "2026-01-20");
    expect(b.accruedDays).toBe(2.5);
    expect(b.carriedInDays).toBe(7.5);
    expect(b.balanceDays).toBe(10);
  });

  it("carry_forward_max_days = 0 carries nothing", async () => {
    const c = await h.createTenant({ name: "T224Cap0" });
    const cb = `/api/companies/${c.company.id}`;
    const seed = await c.as.post(`${cb}/employees`, {
      fullName: "Cap Zero",
      nationality: "IN",
      joinDate: "2023-03-15",
      basicSalary: "9000.00",
      openingGratuityProvision: "0.00",
    });
    expect(seed.status, seed.text).toBe(201);
    await h.sql(
      `UPDATE employees SET created_at = '2023-03-15T08:00:00', opening_gratuity_as_of = '2023-03-15'
        WHERE id = $1`,
      [seed.body.id]
    );
    await h.sql(
      `UPDATE leave_types SET carry_forward_max_days = 0 WHERE company_id = $1 AND code = 'annual'`,
      [c.company.id]
    );
    const r = await c.as.get(`/api/employees/${seed.body.id}/leave-balances?asOf=2027-01-20`);
    const b = (r.body as Bal[]).find((x) => x.code === "annual")!;
    expect(b.carriedInDays).toBe(0);
    expect(b.balanceDays).toBe(2.5);
  });

  it("no carry from years before the employee was added to the system", async () => {
    // Joined 2021 but entered on 2027-01-05: nothing is known about 2021-2026.
    const e = await employee("Imported", "2021-01-01", "2027-01-05");
    const b = await annual(e.id, "2027-01-20");
    expect(b.carriedInDays).toBe(0);
    expect(b.balanceDays).toBe(2.5);
    // Added on 2026-12-01: the tracking-start year accrues only from that date (T-239),
    // 1 month = 2.5 days, not the full 30, so 2027 carries 2.5 (balance 2.5 + 2.5).
    const e2 = await employee("Imported 2026", "2021-01-01", "2026-12-01");
    const b2 = await annual(e2.id, "2027-01-20");
    expect(b2.carriedInDays).toBe(2.5);
    expect(b2.balanceDays).toBe(5);
  });

  it("a posted settlement pays the carried days: 17.5 x basic / 30 = 5,250.00", async () => {
    // A past termination date: the ledger refuses future-dated postings.
    // 2022-2025 carry 15; 2026-01-20 accrues 2.5 -> 17.5 days.
    const e = await employee("Posted Leaver", "2022-03-15");
    const body = {
      employeeId: e.id,
      terminationDate: "2026-01-20",
      reason: "Resignation",
    };
    const preview = await t.as.post(`${base}/payroll/settlements/preview`, body);
    expect(preview.status, preview.text).toBe(200);
    expect(preview.body.leaveEncashment).toBe("5250.00");
    const posted = await t.as.post(`${base}/payroll/settlements`, body);
    expect(posted.status, posted.text).toBe(201);
    const [row] = await h.sql<{ leave_encashment: string }>(
      `SELECT leave_encashment::text AS leave_encashment FROM payroll_settlements
        WHERE employee_id = $1 AND company_id = $2`,
      [e.id, t.company.id]
    );
    expect(row.leave_encashment).toBe("5250.00");
  });
});
