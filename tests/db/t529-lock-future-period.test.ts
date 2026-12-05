/**
 * T-529: lock-period and year-end-close refuse a period that has not ended (422
 * PERIOD_NOT_ENDED) before anything is written. Locking on the last day itself is allowed.
 */
import { beforeAll, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
let t: Tenant;
let tToday: Tenant;
let base: string;

const iso = (d: Date) => d.toISOString().slice(0, 10);
const now = new Date();
const nextMonthEnd = iso(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 2, 0)));
const lastMonthEnd = iso(new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 0)));
// Boundary dates come from the same helper the route uses (Dubai business date).
const addDays = (ymd: string, n: number) => {
  const [y, m, d] = ymd.split("-").map(Number);
  return iso(new Date(Date.UTC(y, m - 1, d + n)));
};
const futureFiscalYearEnd = `${now.getUTCFullYear() + 1}-12-31`;

beforeAll(async () => {
  t = await h.createTenant({ name: "T529" });
  base = `/api/companies/${t.company.id}/month-end`;
  // Separate company: locking "today" would otherwise lock through today for the cases above.
  tToday = await h.createTenant({ name: "T529-today" });
});

async function count(table: string, where = "") {
  const rows = await h.sql(
    `SELECT count(*)::int AS n FROM ${table} WHERE company_id = $1 ${where}`,
    [t.company.id]
  );
  return rows[0].n as number;
}

describe("T-529 period must have ended before lock or close", () => {
  it("lock-period for next month's end is 422 and writes no month_end_close row", async () => {
    const res = await t.as.post(`${base}/lock-period`, {
      periodEnd: nextMonthEnd,
      overrideChecklist: true,
      lockType: "hard",
      reason: "t529",
    });
    expect(res.status, res.text).toBe(422);
    expect(res.body.code).toBe("PERIOD_NOT_ENDED");
    expect(await count("month_end_close")).toBe(0);
  });

  it("year-end-close for a fiscal year ending after today is 422 and writes nothing", async () => {
    const entriesBefore = await count("journal_entries");
    const res = await t.as.post(`${base}/year-end-close`, {
      fiscalYearEnd: futureFiscalYearEnd,
      overrideChecklist: true,
      hardClose: true,
      reason: "t529",
    });
    expect(res.status, res.text).toBe(422);
    expect(res.body.code).toBe("PERIOD_NOT_ENDED");
    expect(await count("journal_entries")).toBe(entriesBefore);
    expect(await count("month_end_close")).toBe(0);
    expect(await count("fiscal_year_closes")).toBe(0);
  });

  it("lock-period for last month's end still succeeds", async () => {
    const res = await t.as.post(`${base}/lock-period`, {
      periodEnd: lastMonthEnd,
      overrideChecklist: true,
      lockType: "hard",
      reason: "t529",
    });
    expect(res.status, res.text).toBe(200);
    expect(await count("month_end_close", "AND status = 'locked'")).toBe(1);
  });

  it("lock-period for tomorrow (Dubai) is 422 and writes no month_end_close row", async () => {
    const { todayDubai } = await import("@shared/accounting-date");
    const res = await t.as.post(`${base}/lock-period`, {
      periodEnd: addDays(todayDubai(), 1),
      overrideChecklist: true,
      lockType: "hard",
      reason: "t529",
    });
    expect(res.status, res.text).toBe(422);
    expect(res.body.code).toBe("PERIOD_NOT_ENDED");
    expect(await count("month_end_close", "AND status = 'locked'")).toBe(1);
  });

  it("lock-period dated today (Dubai) succeeds", async () => {
    const { todayDubai } = await import("@shared/accounting-date");
    const res = await tToday.as.post(`/api/companies/${tToday.company.id}/month-end/lock-period`, {
      periodEnd: todayDubai(),
      overrideChecklist: true,
      lockType: "hard",
      reason: "t529",
    });
    expect(res.status, res.text).toBe(200);
  });
});
