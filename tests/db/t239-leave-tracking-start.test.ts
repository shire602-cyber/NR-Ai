/**
 * T-239: the leave tracking-start year accrues from the tracking-start date, the
 * created_at day is read in Dubai time, a later as-of wins, and a PATCH of the opening
 * provision alone keeps the stored as-of (and so the carry).
 */
import { beforeAll, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
let t: Tenant;
let base: string;

interface Bal {
  code: string;
  carriedInDays: number;
  balanceDays: number;
}

async function employee(joinDate: string, createdUtc: string, asOf: string | null) {
  const r = await t.as.post(`${base}/employees`, {
    fullName: `E ${createdUtc} ${asOf}`,
    nationality: "IN",
    joinDate,
    basicSalary: "9000.00",
    openingGratuityProvision: "0.00",
  });
  expect(r.status, r.text).toBe(201);
  await h.sql(
    `UPDATE employees SET created_at = $2::timestamp, opening_gratuity_as_of = $3::date WHERE id = $1`,
    [r.body.id, createdUtc, asOf]
  );
  return r.body as { id: string };
}

async function annual(employeeId: string, asOf: string): Promise<Bal> {
  const r = await t.as.get(`/api/employees/${employeeId}/leave-balances?asOf=${asOf}`);
  expect(r.status, r.text).toBe(200);
  return (r.body as Bal[]).find((b) => b.code === "annual")!;
}

beforeAll(async () => {
  t = await h.createTenant({ name: "T239" });
  base = `/api/companies/${t.company.id}`;
});

describe("T-239 leave tracking start", () => {
  it("created 2026-12-31T21:00 UTC is 2027 in Dubai: tracking starts 2027, 2026 carries nothing", async () => {
    const e = await employee("2021-01-01", "2026-12-31T21:00:00", null);
    // Tracking starts 2027-01-01 (Dubai), so nothing carries into 2027 ...
    const b27 = await annual(e.id, "2027-01-20");
    expect(b27.carriedInDays).toBe(0);
    // ... and 2027 accrues in full (30, capped at 15) into 2028.
    const b28 = await annual(e.id, "2028-01-20");
    expect(b28.carriedInDays).toBe(15);
  });

  it("an as-of year later than the created year wins", async () => {
    const e = await employee("2021-01-01", "2025-03-01T08:00:00", "2027-01-05");
    const b = await annual(e.id, "2027-01-20");
    expect(b.carriedInDays).toBe(0);
    expect(b.balanceDays).toBe(2.5);
  });

  it("joined 2026-02-01, created 2026-12-01: carries 2.5 into 2027, not 15", async () => {
    const e = await employee("2026-02-01", "2026-12-01T08:00:00", "2026-12-01");
    const b = await annual(e.id, "2027-01-20");
    expect(b.carriedInDays).toBe(2.5);
  });

  it("created 2026-11-16: 2 months = 5.0 carried", async () => {
    const e = await employee("2021-01-01", "2026-11-16T08:00:00", "2026-11-16");
    const b = await annual(e.id, "2027-01-20");
    expect(b.carriedInDays).toBe(5);
  });

  it("in the tracking-start year the in-year balance accrues from the tracking date", async () => {
    const e = await employee("2021-01-01", "2026-12-01T08:00:00", "2026-12-01");
    const b = await annual(e.id, "2026-12-20");
    expect(b.balanceDays).toBe(2.5);
    const p = await t.as.post(`${base}/payroll/settlements/preview`, {
      employeeId: e.id,
      terminationDate: "2026-12-20",
      reason: "Resignation",
    });
    expect(p.status, p.text).toBe(200);
    expect(p.body.leaveEncashmentDays).toBe(2.5);
  });

  it("before the tracking date nothing accrues: a 2026 settlement for a 2027-tracked employee is 0 days", async () => {
    const e = await employee("2021-01-01", "2027-01-05T08:00:00", "2027-01-05");
    const p = await t.as.post(`${base}/payroll/settlements/preview`, {
      employeeId: e.id,
      terminationDate: "2026-12-31",
      reason: "Resignation",
    });
    expect(p.status, p.text).toBe(200);
    expect(p.body.leaveEncashmentDays).toBe(0);
  });

  it("the sick entitlement keeps its full yearly grant in the tracking-start year", async () => {
    const e = await employee("2021-01-01", "2026-12-01T08:00:00", "2026-12-01");
    const r = await t.as.get(`/api/employees/${e.id}/leave-balances?asOf=2026-12-20`);
    expect(r.status, r.text).toBe(200);
    const sick = (r.body as Bal[]).find((b) => b.code === "sick")!;
    expect(sick.balanceDays).toBe(15);
  });

  it("a PATCH of the provision alone keeps the stored as-of and the carry", async () => {
    const e = await employee("2021-01-01", "2026-01-01T08:00:00", "2026-01-01");
    const before = await annual(e.id, "2027-01-20");
    expect(before.carriedInDays).toBe(15);
    const r = await t.as.patch(`/api/employees/${e.id}`, { openingGratuityProvision: "0.00" });
    expect(r.status, r.text).toBe(200);
    const [row] = await h.sql<{ d: string }>(
      `SELECT to_char(opening_gratuity_as_of, 'YYYY-MM-DD') AS d FROM employees WHERE id = $1`,
      [e.id]
    );
    expect(row.d).toBe("2026-01-01");
    const after = await annual(e.id, "2027-01-20");
    expect(after.carriedInDays).toBe(15);
  });

  // T-257: leave taken counts only from the tracking date in the tracking-start year.
  async function takeLeave(empId: string, code: string, start: string, end: string, days: number) {
    const lt = await t.as.get(`${base}/payroll/leave-types`);
    const type = (lt.body as Array<{ id: string; code: string }>).find((x) => x.code === code)!;
    const req = await t.as.post(`${base}/payroll/leave-requests`, {
      employeeId: empId,
      leaveTypeId: type.id,
      startDate: start,
      endDate: end,
    });
    expect(req.status, req.text).toBe(201);
    const dec = await t.as.post(`${base}/payroll/leave-requests/${req.body.id}/decision`, {
      decision: "approve",
    });
    expect(dec.status, dec.text).toBe(200);
    await h.sql(`UPDATE leave_requests SET days = $2 WHERE id = $1 AND company_id = $3`, [
      req.body.id,
      days,
      t.company.id,
    ]);
  }

  it("T-257: a backfilled request before the tracking date is excluded; settlement encashes 2.5", async () => {
    const e = await employee("2021-01-01", "2026-12-01T08:00:00", "2026-12-01");
    await takeLeave(e.id, "annual", "2026-03-02", "2026-03-11", 10);
    const b = await annual(e.id, "2026-12-20");
    expect(b.balanceDays).toBe(2.5);
    const p = await t.as.post(`${base}/payroll/settlements/preview`, {
      employeeId: e.id,
      terminationDate: "2026-12-20",
      reason: "Resignation",
    });
    expect(p.status, p.text).toBe(200);
    expect(p.body.leaveEncashmentDays).toBe(2.5);
  });

  it("T-257: leave taken after the tracking date still reduces the balance", async () => {
    const e = await employee("2021-01-01", "2026-12-01T08:00:00", "2026-12-01");
    await takeLeave(e.id, "annual", "2026-03-02", "2026-03-11", 10);
    await takeLeave(e.id, "annual", "2026-12-14", "2026-12-14", 1);
    const b = await annual(e.id, "2026-12-20");
    expect(b.balanceDays).toBe(1.5);
  });

  it("T-257: sick leave before the tracking date still counts against the full grant", async () => {
    const e = await employee("2021-01-01", "2026-12-01T08:00:00", "2026-12-01");
    await takeLeave(e.id, "sick", "2026-03-02", "2026-03-04", 3);
    const r = await t.as.get(`/api/employees/${e.id}/leave-balances?asOf=2026-12-20`);
    const sick = (r.body as Bal[]).find((b) => b.code === "sick")!;
    expect(sick.balanceDays).toBe(12);
  });

  it("T-254e: pending days after the tracking date are kept, those before it are cut", async () => {
    const e = await employee("2021-01-01", "2026-12-01T08:00:00", "2026-12-01");
    const lt = await t.as.get(`${base}/payroll/leave-types`);
    const type = (lt.body as Array<{ id: string; code: string }>).find((x) => x.code === "annual")!;
    const req = await t.as.post(`${base}/payroll/leave-requests`, {
      employeeId: e.id,
      leaveTypeId: type.id,
      startDate: "2026-11-25",
      endDate: "2026-12-04",
    });
    expect(req.status, req.text).toBe(201);
    await h.sql(`UPDATE leave_requests SET days = 10 WHERE id = $1 AND company_id = $2`, [
      req.body.id,
      t.company.id,
    ]);
    const r = await t.as.get(`/api/employees/${e.id}/leave-balances?asOf=2026-12-20`);
    const a = (r.body as Array<Bal & { pendingDays: number }>).find((b) => b.code === "annual")!;
    // 10 days over 25 Nov - 4 Dec: only 1-4 Dec (4 of 10 days) fall on or after the tracking date.
    expect(a.pendingDays).toBe(4);
  });

  it("T-254e: a year before the tracking year counts no taken leave", async () => {
    const e = await employee("2021-01-01", "2026-12-01T08:00:00", "2026-12-01");
    await takeLeave(e.id, "annual", "2025-03-03", "2025-03-07", 5);
    // A pending request in the same prior year is cut as well.
    const lt = await t.as.get(`${base}/payroll/leave-types`);
    const type = (lt.body as Array<{ id: string; code: string }>).find((x) => x.code === "annual")!;
    const pending = await t.as.post(`${base}/payroll/leave-requests`, {
      employeeId: e.id,
      leaveTypeId: type.id,
      startDate: "2025-06-02",
      endDate: "2025-06-04",
    });
    expect(pending.status, pending.text).toBe(201);
    await h.sql(`UPDATE leave_requests SET days = 3 WHERE id = $1 AND company_id = $2`, [
      pending.body.id,
      t.company.id,
    ]);
    const b = (await annual(e.id, "2025-12-20")) as Bal & {
      takenDays: number;
      pendingDays: number;
    };
    expect(b.balanceDays).toBe(0);
    expect(b.takenDays).toBe(0);
    expect(b.pendingDays).toBe(0);
  });
});
