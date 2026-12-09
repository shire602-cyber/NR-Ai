/**
 * T-pilot-ops-alerts (P08): app errors reach OPS_ALERT_EMAIL through the outbox, the admin test
 * incident proves the path (409 when it is not active), and the same error is not re-sent inside
 * the fingerprint window.
 */
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

vi.mock("../../server/middleware/auth", async (orig) => ({
  ...(await orig<typeof import("../../server/middleware/auth")>()),
  optionalAuthUser: vi.fn(async () => ({ isAdmin: true })),
}));

const h = useHarness();

/** The detailed /health body (the harness serves its own minimal /health, so call the handler). */
async function healthChecks(): Promise<any> {
  const { createHealthHandler } = await import("../../server/routes/admin-health.routes");
  let body: any;
  const res: any = { status: () => res, json: (b: unknown) => (body = b) };
  await createHealthHandler("test")({} as any, res);
  return body.checks;
}
// Assembled at runtime so no literal looks like a provider key.
const PLACEHOLDER_KEY = ["re", "_placeholder_for_tests"].join("");
const OPS = "ops-oncall@example.test";

type OutboxRow = {
  id: string;
  to_address: string;
  category: string;
  subject: string;
  text_body: string | null;
  status: string;
};

const opsRows = () =>
  h.sql<OutboxRow>(
    `SELECT id, to_address, category, subject, text_body, status FROM email_outbox
      WHERE category = 'ops-alert' AND to_address = $1 ORDER BY created_at`,
    [OPS]
  );

async function waitForRows(count: number): Promise<OutboxRow[]> {
  for (let i = 0; i < 40; i++) {
    const rows = await opsRows();
    if (rows.length >= count) return rows;
    await new Promise((r) => setTimeout(r, 100));
  }
  return opsRows();
}

const saved = { ops: process.env.OPS_ALERT_EMAIL, resend: process.env.RESEND_API_KEY };

describe("T-pilot-ops-alerts", () => {
  beforeAll(async () => {
    const { setEmailTransportOverride } = await import("../../server/outbox");
    setEmailTransportOverride({ name: "test", send: async () => ({ id: "mem-1" }) } as any);
  });
  afterEach(() => {
    vi.restoreAllMocks();
  });
  afterAll(async () => {
    const { setEmailTransportOverride } = await import("../../server/outbox");
    setEmailTransportOverride(null);
    if (saved.ops === undefined) delete process.env.OPS_ALERT_EMAIL;
    else process.env.OPS_ALERT_EMAIL = saved.ops;
    if (saved.resend === undefined) delete process.env.RESEND_API_KEY;
    else process.env.RESEND_API_KEY = saved.resend;
  });

  it("returns 409 ALERT_PATH_INACTIVE when OPS_ALERT_EMAIL is not set, and reports logs-only", async () => {
    delete process.env.OPS_ALERT_EMAIL;
    process.env.RESEND_API_KEY = PLACEHOLDER_KEY;
    const admin = await h.createTenant({ name: "OpsAdminA", isAdmin: true });
    const res = await admin.as.post("/api/admin/monitoring/test-event", {});
    expect(res.status, res.text).toBe(409);
    expect(res.body.code).toBe("ALERT_PATH_INACTIVE");
    expect((await healthChecks()).errorTracking).toBe("logs-only");
  });

  it("queues a test alert for a platform admin; non-admins are refused", async () => {
    process.env.OPS_ALERT_EMAIL = OPS;
    process.env.RESEND_API_KEY = PLACEHOLDER_KEY;
    const admin = await h.createTenant({ name: "OpsAdminB", isAdmin: true });
    const owner = await h.createTenant({ name: "OpsOwnerB" });

    const denied = await owner.as.post("/api/admin/monitoring/test-event", {});
    expect(denied.status).toBe(403);
    const anon = await h.anon.post("/api/admin/monitoring/test-event", {});
    expect([401, 403]).toContain(anon.status);

    const bad = await admin.as.post("/api/admin/monitoring/test-event", { note: "x".repeat(201) });
    expect(bad.status).toBe(400);
    const unknown = await admin.as.post("/api/admin/monitoring/test-event", { extra: 1 });
    expect(unknown.status).toBe(400);

    const ok = await admin.as.post("/api/admin/monitoring/test-event", { note: "pilot drill" });
    expect(ok.status, ok.text).toBe(202);
    expect(typeof ok.body.outboxId).toBe("string");

    expect((await healthChecks()).errorTracking).toBe("email");

    const rows = await opsRows();
    const row = rows.find((r) => r.id === ok.body.outboxId);
    expect(row).toBeTruthy();
    expect(row!.category).toBe("ops-alert");
    expect(row!.subject).toContain("OpsTestIncident");
    expect(row!.text_body).toContain("Revision:");

    // The drill is audited with the acting admin.
    const audit = await h.sql<{ user_id: string }>(
      `SELECT user_id FROM audit_logs WHERE action = 'ops.test_incident' AND resource_id = $1`,
      [ok.body.outboxId]
    );
    expect(audit).toHaveLength(1);

    // A second drill bypasses the per-fingerprint window.
    const again = await admin.as.post("/api/admin/monitoring/test-event", {});
    expect(again.status, again.text).toBe(202);
    expect(again.body.outboxId).not.toBe(ok.body.outboxId);

    // Drills have their own cap of 3 per hour; the 409 above did not count toward it.
    const third = await admin.as.post("/api/admin/monitoring/test-event", {});
    expect(third.status, third.text).toBe(202);
    const fourth = await admin.as.post("/api/admin/monitoring/test-event", {});
    expect(fourth.status).toBe(429);
    expect(fourth.body.code).toBe("ALERT_RATE_CAPPED");
  });

  it("alerts once for a forced 5xx and not again for the same error within 15 minutes", async () => {
    process.env.OPS_ALERT_EMAIL = OPS;
    process.env.RESEND_API_KEY = PLACEHOLDER_KEY;
    const { resetOpsAlertThrottle } = await import("../../server/services/ops-alerts");
    resetOpsAlertThrottle();
    const before = (await opsRows()).length;
    const admin = await h.createTenant({ name: "OpsAdminC", isAdmin: true });
    const { storage } = await import("../../server/storage");
    vi.spyOn(storage, "getAdminSettings").mockRejectedValue(
      new Error("db exploded for victim@customer.example.test")
    );

    const first = await admin.as.get("/api/admin/settings");
    expect(first.status).toBe(500);
    const rows = await waitForRows(before + 1);
    expect(rows).toHaveLength(before + 1);
    const alert = rows[rows.length - 1];
    expect(alert.text_body).toContain("/admin/settings");
    expect(alert.text_body).not.toContain("victim@");

    const second = await admin.as.get("/api/admin/settings");
    expect(second.status).toBe(500);
    await new Promise((r) => setTimeout(r, 500));
    expect(await opsRows()).toHaveLength(before + 1);
  });
});
