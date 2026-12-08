/**
 * T-554: the "Register for corporate tax" deadline comes from the incorporation date the user
 * recorded, never silently from the signup date.
 */
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();
let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

async function generate(t: Tenant): Promise<void> {
  const gen = await t.as.post(`/api/companies/${t.company.id}/compliance-calendar/generate`, {
    year: 2026,
  });
  expect(gen.status, gen.text).toBe(200);
}

async function registrationRow(t: Tenant) {
  const rows = await h.sql(
    `SELECT to_char(event_date, 'YYYY-MM-DD') AS event_date, status, description
       FROM compliance_calendar
      WHERE company_id = $1 AND obligation_key = 'ct_registration'`,
    [t.company.id]
  );
  expect(rows).toHaveLength(1);
  return rows[0] as { event_date: string; status: string; description: string };
}

async function setIncorporation(t: Tenant, date: string | null) {
  const put = await t.as.put(`/api/companies/${t.company.id}/corporate-tax/profile`, {
    incorporationDate: date,
  });
  expect(put.status, put.text).toBe(200);
  return put;
}

describe("T-554 CT registration deadline", () => {
  it("(a) incorporation 2022-05-10 gives 2024-07-31 and is overdue", async () => {
    restore = freezeTime("2026-06-01T08:00:00Z");
    const t = await h.createTenant({ name: "T554a" });
    const put = await setIncorporation(t, "2022-05-10");
    expect(put.body.incorporationDate).toBe("2022-05-10");
    const got = await t.as.get(`/api/companies/${t.company.id}/corporate-tax/profile`);
    expect(got.body.incorporationDate).toBe("2022-05-10");
    await generate(t);
    const row = await registrationRow(t);
    expect(row.event_date).toBe("2024-07-31");
    expect(row.status).toBe("overdue");
    expect(row.description).not.toMatch(/incorporation date/i);
  });

  it("(b) incorporation 2025-02-01 gives 2025-05-01", async () => {
    restore = freezeTime("2025-03-01T08:00:00Z");
    const t = await h.createTenant({ name: "T554b" });
    await setIncorporation(t, "2025-02-01");
    await generate(t);
    const row = await registrationRow(t);
    expect(row.event_date).toBe("2025-05-01");
    expect(row.status).toBe("upcoming");
  });

  it("(c) setting the date moves the existing row; unknown date says so", async () => {
    restore = freezeTime("2026-06-01T08:00:00Z");
    const t = await h.createTenant({ name: "T554c" });
    await generate(t);
    const before = await registrationRow(t);
    expect(before.description).toMatch(/add the incorporation date for the exact deadline/);
    await setIncorporation(t, "2025-02-01");
    await generate(t);
    const after = await registrationRow(t);
    expect(after.event_date).toBe("2025-05-01");
    expect(after.event_date).not.toBe(before.event_date);
    expect(after.description).not.toMatch(/incorporation date/i);
  });

  it("(d) a company with a corporate tax TRN gets a completed row", async () => {
    restore = freezeTime("2026-06-01T08:00:00Z");
    const t = await h.createTenant({
      name: "T554d",
      companyColumns: { corporate_tax_id: "100000000000003" },
    });
    await setIncorporation(t, "2022-05-10");
    await generate(t);
    const row = await registrationRow(t);
    expect(row.status).toBe("completed");
  });
});
