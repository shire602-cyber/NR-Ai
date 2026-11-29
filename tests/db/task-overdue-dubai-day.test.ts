/**
 * Follow-up to #273: server task-overdue counts use the Dubai business day. Task due dates are
 * stored as Dubai day-boundary instants (2026-03-31T20:00:00.000Z is 1 April in Dubai). At
 * 10:00 Dubai on 1 April (06:00Z) a task due 1 April is not overdue and a task due 31 March is.
 * The old comparison (`due instant < now`) counted the 1 April task as overdue from 04:00 Dubai.
 */
import { afterEach, describe, expect, it } from "vitest";
import { freezeTime, useHarness } from "./harness";

const h = useHarness();

// 06:00Z = 10:00 in Dubai on 1 April 2026.
const MID_DAY_DUBAI = "2026-04-01T06:00:00.000Z";
const DUE_TODAY = "2026-03-31T20:00:00.000Z"; // 1 April in Dubai
const DUE_YESTERDAY = "2026-03-30T20:00:00.000Z"; // 31 March in Dubai

let restore: (() => void) | null = null;
afterEach(() => {
  restore?.();
  restore = null;
});

async function addTask(companyId: string, title: string, due: string) {
  await h.sql(
    `INSERT INTO compliance_tasks (company_id, title, category, status, due_date)
     VALUES ($1, $2, 'other', 'pending', $3)`,
    [companyId, title, due]
  );
}

describe("task overdue counts use the Dubai day", () => {
  it("admin health overview: due today is healthy, due yesterday needs attention", async () => {
    restore = freezeTime(MID_DAY_DUBAI);
    const admin = await h.createTenant({ name: "HealthAdmin", isAdmin: true });
    const today = await h.createTenant({ name: "HealthToday" });
    const yesterday = await h.createTenant({ name: "HealthYesterday" });
    await addTask(today.company.id, "Due today", DUE_TODAY);
    await addTask(yesterday.company.id, "Due yesterday", DUE_YESTERDAY);

    const res = await admin.as.get("/api/admin/clients/health-overview");
    expect(res.status, res.text).toBe(200);
    const rows = (Array.isArray(res.body) ? res.body : res.body.clients) as any[];
    const byId = new Map(rows.map((r) => [r.companyId, r]));
    expect(byId.get(today.company.id)?.status).toBe("healthy");
    expect(byId.get(yesterday.company.id)?.status).toBe("attention");
  });

  it("evidence centre: only the task due the day before is an overdue filing risk", async () => {
    restore = freezeTime(MID_DAY_DUBAI);
    const t = await h.createTenant({ name: "EvidenceOverdue" });
    await addTask(t.company.id, "Due today", DUE_TODAY);
    await addTask(t.company.id, "Due yesterday", DUE_YESTERDAY);

    const res = await t.as.get(`/api/companies/${t.company.id}/evidence-center`);
    expect(res.status, res.text).toBe(200);
    const overdue = (res.body.filingRiskScan as any[])
      .filter((i) => String(i.id).startsWith("compliance-task:"))
      .map((i) => i.title as string);
    expect(overdue).toHaveLength(1);
    expect(overdue[0]).toContain("Due yesterday");
  });
});
