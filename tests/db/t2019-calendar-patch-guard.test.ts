/**
 * T-2019: the compliance calendar PATCH validates a transition against the row it read, so its
 * UPDATE must be guarded on that status. A change landing between the read and the write (a
 * regeneration flip, another user) is a 409 COMPLIANCE_STATUS_CHANGED, not a silent overwrite,
 * and no audit row is written.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
afterEach(() => vi.restoreAllMocks());

const cal = (t: Tenant) => `/api/companies/${t.company.id}/compliance-calendar`;

async function manualEvent(t: Tenant, eventDate = "2026-12-31"): Promise<string> {
  const res = await t.as.post(cal(t), {
    eventType: "other",
    description: "T-2019 manual event",
    eventDate,
  });
  expect(res.status, res.text).toBe(201);
  return (res.body as { id: string }).id;
}

async function statusOf(t: Tenant, id: string) {
  const rows = await h.sql(`SELECT status FROM compliance_calendar WHERE id = $1`, [id]);
  return (rows[0] as { status: string }).status;
}

async function auditRows(t: Tenant, id: string) {
  return h.sql(
    `SELECT action FROM audit_logs WHERE company_id = $1 AND resource_id = $2 AND action LIKE 'compliance_obligation.%'`,
    [t.company.id, id]
  );
}

describe("T-2019 calendar PATCH status guard", () => {
  it("a normal PATCH applies and is audited", async () => {
    const t = await h.createTenant();
    const id = await manualEvent(t);
    const res = await t.as.patch(`${cal(t)}/${id}`, { status: "completed" });
    expect(res.status, res.text).toBe(200);
    expect(await statusOf(t, id)).toBe("completed");
    expect(await auditRows(t, id)).toHaveLength(1);
  });

  it("a past-due row (stored upcoming, shown overdue) can be completed", async () => {
    const t = await h.createTenant();
    const id = await manualEvent(t, "2020-01-31");
    const list = await t.as.get(`${cal(t)}?from=2020-01-01&to=2020-12-31&generate=false`);
    const shown = (list.body as Array<{ id: string; status: string }>).find((r) => r.id === id);
    expect(shown?.status).toBe("overdue");
    expect(await statusOf(t, id)).toBe("upcoming");
    const res = await t.as.patch(`${cal(t)}/${id}`, { status: "completed" });
    expect(res.status, res.text).toBe(200);
    expect(await statusOf(t, id)).toBe("completed");
    expect(await auditRows(t, id)).toHaveLength(1);
  });

  it("dismiss, undo and re-dismiss on a past-due row all succeed", async () => {
    const t = await h.createTenant();
    const id = await manualEvent(t, "2020-01-31");
    for (const status of ["dismissed", "upcoming", "dismissed"]) {
      const res = await t.as.patch(`${cal(t)}/${id}`, { status, note: "not applicable" });
      expect(res.status, res.text).toBe(200);
      expect(await statusOf(t, id)).toBe(status);
    }
    expect(await auditRows(t, id)).toHaveLength(3);
  });

  it("a status change between the read and the write is a 409 with no audit row", async () => {
    const t = await h.createTenant();
    const id = await manualEvent(t);
    const { pool } = await import("../../server/db");
    const realQuery = pool.query.bind(pool) as (...a: any[]) => Promise<any>;
    let flipped = false;
    vi.spyOn(pool, "query").mockImplementation((async (...args: any[]) => {
      const text = typeof args[0] === "string" ? args[0] : "";
      if (!flipped && text.includes("UPDATE compliance_calendar") && text.includes("RETURNING")) {
        flipped = true;
        await h.sql(`UPDATE compliance_calendar SET status = 'completed' WHERE id = $1`, [id]);
      }
      return realQuery(...args);
    }) as any);

    const res = await t.as.patch(`${cal(t)}/${id}`, { status: "dismissed", note: "not needed" });
    vi.restoreAllMocks();
    expect(flipped).toBe(true);
    expect(res.status, res.text).toBe(409);
    expect((res.body as { code?: string }).code).toBe("COMPLIANCE_STATUS_CHANGED");
    expect(await statusOf(t, id)).toBe("completed");
    expect(await auditRows(t, id)).toHaveLength(0);
  });

  it("a row deleted between the read and the write is a 404, not a 409", async () => {
    const t = await h.createTenant();
    const id = await manualEvent(t);
    const { pool } = await import("../../server/db");
    const realQuery = pool.query.bind(pool) as (...a: any[]) => Promise<any>;
    let deleted = false;
    vi.spyOn(pool, "query").mockImplementation((async (...args: any[]) => {
      const text = typeof args[0] === "string" ? args[0] : "";
      if (!deleted && text.includes("UPDATE compliance_calendar") && text.includes("RETURNING")) {
        deleted = true;
        await h.sql(`DELETE FROM compliance_calendar WHERE id = $1`, [id]);
      }
      return realQuery(...args);
    }) as any);
    const res = await t.as.patch(`${cal(t)}/${id}`, { status: "completed" });
    vi.restoreAllMocks();
    expect(deleted).toBe(true);
    expect(res.status, res.text).toBe(404);
    expect(await auditRows(t, id)).toHaveLength(0);
  });

  it("another tenant's row is still a 404", async () => {
    const t = await h.createTenant();
    const other = await h.createSecondTenant({ name: "T2019 other" });
    const id = await manualEvent(other);
    const res = await t.as.patch(`${cal(t)}/${id}`, { status: "completed" });
    expect(res.status).toBe(404);
  });
});
