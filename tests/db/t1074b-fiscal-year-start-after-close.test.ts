/**
 * T-1074B: the fiscal year start month cannot change once a fiscal year has been closed,
 * because the stored close covers dates derived from the old month and a new close under the
 * new month would overlap it. Every route that updates a company goes through
 * storage.updateCompany, which holds the guard. Reopening the year lifts it.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function closeYear(t: Awaited<ReturnType<typeof h.createTenant>>, end: string) {
  const url = `/api/companies/${t.company.id}/month-end`;
  const settings = await t.as.put(`${url}/settings`, { requireChecklistToLock: false });
  expect(settings.status, settings.text).toBe(200);
  const close = await t.as.post(`${url}/year-end-close`, {
    fiscalYearEnd: end,
    reason: "Annual review completed",
  });
  expect(close.status, close.text).toBe(201);
}

async function startMonth(id: string): Promise<number> {
  const rows = await h.sql<{ m: number }>(
    `SELECT fiscal_year_start_month AS m FROM companies WHERE id = $1`,
    [id]
  );
  return rows[0].m;
}

describe("[T-1074B] fiscal year start after a close", () => {
  it("refuses the change on a company with a closed year, and allows it without one", async () => {
    const free = await h.createTenant({ name: "T1074B Free" });
    const ok = await free.as.patch(`/api/companies/${free.company.id}`, {
      fiscalYearStartMonth: 4,
    });
    expect(ok.status, ok.text).toBe(200);
    expect(await startMonth(free.company.id)).toBe(4);

    const t = await h.createTenant({ name: "T1074B Closed" });
    await closeYear(t, "2025-12-31");
    for (const call of ["patch", "put"] as const) {
      const res = await t.as[call](`/api/companies/${t.company.id}`, { fiscalYearStartMonth: 7 });
      expect(res.status, res.text).toBe(409);
      expect(res.body.code).toBe("FISCAL_YEAR_START_LOCKED");
    }
    expect(await startMonth(t.company.id)).toBe(1);

    // Re-sending the current month, and other fields, still work.
    const same = await t.as.patch(`/api/companies/${t.company.id}`, {
      fiscalYearStartMonth: 1,
      name: "T1074B Closed Renamed",
    });
    expect(same.status, same.text).toBe(200);
  });

  it("refuses it on the admin route too, and allows it again after the year is reopened", async () => {
    const t = await h.createTenant({ name: "T1074B Admin" });
    const admin = await h.createTenant({
      name: "T1074B Admin user",
      isAdmin: true,
      userType: "admin",
    });
    await closeYear(t, "2025-12-31");
    const res = await admin.as.patch(`/api/admin/companies/${t.company.id}`, {
      fiscalYearStartMonth: 7,
    });
    expect(res.status, res.text).toBe(409);
    expect(res.body.code).toBe("FISCAL_YEAR_START_LOCKED");

    const reopen = await t.as.post(
      `/api/companies/${t.company.id}/month-end/year-end-close/reopen`,
      { fiscalYearEnd: "2025-12-31", reason: "Correcting the start month" }
    );
    expect(reopen.status, reopen.text).toBe(200);
    const after = await t.as.patch(`/api/companies/${t.company.id}`, { fiscalYearStartMonth: 7 });
    expect(after.status, after.text).toBe(200);
    expect(await startMonth(t.company.id)).toBe(7);
  });
});
