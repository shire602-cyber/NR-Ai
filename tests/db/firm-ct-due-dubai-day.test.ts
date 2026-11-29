/**
 * Firm bookkeeper dashboard and firm health on the Dubai day (follow-up to #278): VAT/CT
 * days-until are Dubai calendar days, and the firm CT due date follows the 9-month month-end rule.
 */
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, useHarness } from "./harness";

const h = useHarness();
let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

describe("firm days-until and CT due date (Dubai day)", () => {
  it("bookkeeper dashboard and firm health use Dubai calendar days and the canonical CT due date", async () => {
    // 01:00 in Dubai on 31 Mar 2026.
    restore = freezeTime("2026-03-30T21:00:00Z");
    const owner = await h.createTenant({ name: "FirmCtOwner", firmRole: "firm_owner" });
    const c = await owner.as.post("/api/firm/clients", {
      name: "Jul FY Client LLC",
      fiscalYearStartMonth: 7,
    });
    expect(c.status, c.text).toBe(201);
    const companyId = c.body.id as string;
    await h.sql(
      `INSERT INTO vat_returns (company_id, created_by, period_start, period_end, due_date, status)
       VALUES ($1, $2, '2026-01-01', '2026-03-31', '2026-04-28T00:00:00Z', 'draft')`,
      [companyId, owner.user.id]
    );

    const bk = await owner.as.get("/api/firm/bookkeeper-dashboard");
    expect(bk.status, bk.text).toBe(200);
    const row = bk.body.clients.find((x: { companyId: string }) => x.companyId === companyId);
    // Previous period ended 30 Jun 2025: due 31 Mar 2026 (the old clamp gave 30 Mar, already past).
    expect(row.corporateTax.dueDate.slice(0, 10)).toBe("2026-03-31");
    expect(row.corporateTax.daysTilDue).toBe(0);
    // Dubai day 31 Mar: the open quarter is Q1, so the period to file is Q4 2025, due 28 Jan 2026,
    // which is 62 days in the past (literal, not recomputed with the code's formula).
    expect(row.vat.dueDate.slice(0, 10)).toBe("2026-01-28");
    expect(row.vat.daysTilDue).toBe(-62);

    const health = await owner.as.get("/api/firm/health");
    expect(health.status, health.text).toBe(200);
    const hc = health.body.clients.find((x: { companyId: string }) => x.companyId === companyId);
    // Due 28 Apr from the 31 Mar Dubai day is 28 days (the old UTC ceil gave 29).
    expect(hc.vatStatus.daysTilDue).toBe(28);
  });
});
