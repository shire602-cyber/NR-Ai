/**
 * T-056: AI GL queue on the real app. A non-member naming another tenant's company gets the
 * documented 403 COMPANY_ACCESS_DENIED from companyRolePolicy (answers before the handler);
 * another tenant's queue item named under the caller's own company is a 404 and is not written.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";
import { insertRow, snapshotRow } from "./row-factory";

const h = useHarness();

describe("T-056 AI GL tenancy on the real app", () => {
  it("naming another tenant's company is the documented 403; their item under our company is 404", async () => {
    const a = await h.createTenant({ name: "T056A" });
    const b = await h.createSecondTenant({ name: "T056B" });
    const id = await insertRow(
      h.sql,
      "ai_gl_queue",
      { companyId: a.company.id, userId: a.user.id },
      { status: "pending_review" }
    );
    const before = await snapshotRow(h.sql, "ai_gl_queue", id);

    const named = await b.as.post(`/api/companies/${a.company.id}/ai-gl/queue/${id}/reject`, {});
    expect(named.status, named.text).toBe(403);
    expect(named.body.code).toBe("COMPANY_ACCESS_DENIED");

    const own = await b.as.post(`/api/companies/${b.company.id}/ai-gl/queue/${id}/accept`, {});
    expect(own.status, own.text).toBe(404);
    expect(own.body.code).toBe("QUEUE_ITEM_NOT_FOUND");
    expect(await snapshotRow(h.sql, "ai_gl_queue", id)).toBe(before);
  });
});

describe("T-056 AI GL handler-level gate", () => {
  it("a platform admin with no membership passes the policy and gets 404 COMPANY_NOT_FOUND", async () => {
    const a = await h.createTenant({ name: "T056C" });
    const admin = await h.createSecondTenant({ name: "T056D", isAdmin: true });
    const r = await admin.as.get(`/api/companies/${a.company.id}/ai-gl/stats`);
    expect(r.status, r.text).toBe(404);
    expect(r.body.code).toBe("COMPANY_NOT_FOUND");
  });
});
