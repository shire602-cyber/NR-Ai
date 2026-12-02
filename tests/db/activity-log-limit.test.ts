/**
 * T-275: the company activity-log route clamps `limit` to 1..500 (default 100) and the storage
 * query filters audit rows by `company_id` only (so idx_audit_logs_company_created is usable).
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

describe("T-275 activity-logs limit and company filter", () => {
  it("non-positive and non-numeric limits fall back to the default", async () => {
    const t = await h.createTenant();
    // More than the default so an unclamped limit (PGlite treats LIMIT -1 as no limit) is visible.
    await h.sql(
      `INSERT INTO audit_logs (user_id, company_id, action, resource_type, resource_id, details)
       SELECT $1::uuid, $2::uuid, 'test.bulk', 'test', 'r' || g, '{}'
         FROM generate_series(1, 150) g`,
      [t.user.id, t.company.id]
    );
    for (const q of ["-1", "0", "abc"]) {
      const res = await t.as.get(`/api/companies/${t.company.id}/activity-logs?limit=${q}`);
      expect(res.status, `limit=${q}: ${res.text}`).toBe(200);
      expect(Array.isArray(res.body)).toBe(true);
      expect(res.body.length, `limit=${q}`).toBe(100);
    }
  });

  it("a huge limit is clamped to 500 rows", async () => {
    const t = await h.createTenant();
    await h.sql(
      `INSERT INTO audit_logs (user_id, company_id, action, resource_type, resource_id, details)
       SELECT $1::uuid, $2::uuid, 'test.bulk', 'test', 'r' || g, '{}'
         FROM generate_series(1, 650) g`,
      [t.user.id, t.company.id]
    );
    const res = await t.as.get(`/api/companies/${t.company.id}/activity-logs?limit=100000`);
    expect(res.status, res.text).toBe(200);
    expect(res.body.length).toBe(500);
    const def = await t.as.get(`/api/companies/${t.company.id}/activity-logs`);
    expect(def.body.length).toBe(100);
  });

  it("shows this company's audit row and not another company's", async () => {
    const a = await h.createTenant();
    const b = await h.createSecondTenant();
    const { recordAudit } = await import("../../server/services/audit.service");
    await recordAudit({
      userId: a.user.id,
      companyId: a.company.id,
      action: "t275.mine",
      entityType: "test",
      entityId: a.company.id,
    });
    await recordAudit({
      userId: b.user.id,
      companyId: b.company.id,
      action: "t275.theirs",
      entityType: "test",
      entityId: b.company.id,
    });
    const res = await a.as.get(`/api/companies/${a.company.id}/activity-logs?limit=500`);
    expect(res.status, res.text).toBe(200);
    const text = JSON.stringify(res.body);
    expect(text).toContain("t275.mine");
    expect(text).not.toContain("t275.theirs");
    expect(text).not.toContain(b.company.id);
  });
});
