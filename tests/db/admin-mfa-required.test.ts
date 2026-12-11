/**
 * R4-01: a platform admin needs MFA enrolled for every admin-only route (reads and writes), and
 * admin writes always need a fresh MFA verification. Enrolment, step-up, logout and the session
 * read stay reachable without MFA so the admin can enrol; non-admins are unaffected.
 */
import { afterEach, describe, expect, it } from "vitest";
import { generateSync } from "otplib";
import { freezeTime, useHarness, type Tenant } from "./harness";

const h = useHarness();

let restoreTime: (() => void) | null = null;
afterEach(() => {
  restoreTime?.();
  restoreTime = null;
});

function codeAt(secret: string, base: number, steps: number): string {
  restoreTime?.();
  const at = base + steps * 30_000;
  restoreTime = freezeTime(at);
  return generateSync({ secret, epoch: Math.floor(at / 1000) });
}

const UNKNOWN_USER = "/api/admin/users/00000000-0000-4000-8000-000000000000";

describe("R4-01 platform admin without MFA", () => {
  it("is refused on admin reads and writes with MFA_ENROLLMENT_REQUIRED", async () => {
    const admin = await h.createTenant({ name: "R401NoMfa", isAdmin: true, mfa: false });
    const targets = [
      await admin.as.get("/api/admin/companies"),
      await admin.as.get("/api/admin/stats"),
      await admin.as.put("/api/admin/settings", { key: "r401.x", value: "1" }),
      await admin.as.delete(UNKNOWN_USER),
      await admin.as.get("/api/internal/growth/tasks"),
      await admin.as.get("/api/exchange-rates/feed/status"),
      await admin.as.get("/api/Admin/companies"),
    ];
    for (const r of targets) {
      expect(r.status, r.text).toBe(403);
      expect(r.body.code).toBe("MFA_ENROLLMENT_REQUIRED");
      expect(r.body.details.setupUrl).toBe("/settings/security");
    }
    const none = await h.sql(`SELECT 1 FROM admin_settings WHERE key = 'r401.x'`);
    expect(none).toHaveLength(0);
  });

  it("is refused on every non-exempt route, including company and firm routes", async () => {
    const admin = await h.createTenant({ name: "R401Wide", isAdmin: true, mfa: false });
    const targets = [
      await admin.as.get("/api/companies"),
      await admin.as.get(`/api/companies/${admin.company.id}/accounts`),
      await admin.as.get(`/api/companies/${admin.company.id}/invoices`),
      await admin.as.post(`/api/companies/${admin.company.id}/journal`, {}),
      await admin.as.get("/api/firm/clients"),
      await admin.as.get("/api/notifications"),
    ];
    for (const r of targets) {
      expect(r.status, r.text).toBe(403);
      expect(r.body.code).toBe("MFA_ENROLLMENT_REQUIRED");
    }
    // Exempt: enrolment/session routes, CSRF token, health.
    for (const path of ["/api/auth/me", "/api/csrf-token", "/api/version"]) {
      const r = await admin.as.get(path);
      expect(r.status, `${path} ${r.text}`).toBeLessThan(400);
    }
  });

  it("can still enrol, read the session and log out", async () => {
    const admin = await h.createTenant({ name: "R401Enrol", isAdmin: true, mfa: false });
    const me = await admin.as.get("/api/auth/me");
    expect(me.status, me.text).toBe(200);
    const base = Date.now();
    const start = await admin.as.post("/api/auth/mfa/enroll", {});
    expect(start.status, start.text).toBe(200);
    const confirm = await admin.as.post("/api/auth/mfa/enroll/confirm", {
      code: codeAt(start.body.secret as string, base, 0),
    });
    expect(confirm.status, confirm.text).toBe(200);
    // Enrolled: the admin surface is open for reads; the write still needs a step-up.
    const read = await admin.as.get("/api/admin/companies");
    expect(read.status, read.text).toBe(200);
    const logout = await admin.as.post("/api/auth/logout", {});
    expect(logout.status, logout.text).toBeLessThan(300);
  });
});

describe("R4-01 platform admin with MFA", () => {
  async function enrolled(name: string): Promise<{ t: Tenant; secret: string; base: number }> {
    const t = await h.createTenant({ name, isAdmin: true, mfa: false });
    const base = Date.now();
    const start = await t.as.post("/api/auth/mfa/enroll", {});
    const secret = start.body.secret as string;
    const confirm = await t.as.post("/api/auth/mfa/enroll/confirm", {
      code: codeAt(secret, base, 0),
    });
    expect(confirm.status, confirm.text).toBe(200);
    return { t, secret, base };
  }

  it("needs a step-up on a write with a stale MFA claim, then is allowed with a fresh one", async () => {
    const { t, secret, base } = await enrolled("R401Stale");
    const denied = await t.as.put("/api/admin/settings", { key: "r401.stale", value: "1" });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("MFA_STEP_UP_REQUIRED");
    const internal = await t.as.post("/api/internal/growth/tasks/run", {});
    expect(internal.status).toBe(403);
    expect(internal.body.code).toBe("MFA_STEP_UP_REQUIRED");

    const step = await t.as.post("/api/auth/mfa/step-up", { code: codeAt(secret, base, 1) });
    expect(step.status, step.text).toBe(200);
    const allowed = await h
      .client(step.body.token as string)
      .put("/api/admin/settings", { key: "r401.fresh", value: "1" });
    expect(allowed.status, allowed.text).toBe(200);
  });

  it("is allowed on a write with an MFA claim inside the window and refused past it", async () => {
    const t = await h.createTenant({ name: "R401Window", isAdmin: true });
    const ok = await t.as.put("/api/admin/settings", { key: "r401.win", value: "1" });
    expect(ok.status, ok.text).toBe(200);
    restoreTime = freezeTime(Date.now() + 11 * 60 * 1000);
    const late = await t.as.put("/api/admin/settings", { key: "r401.win2", value: "1" });
    expect(late.status).toBe(403);
    expect(late.body.code).toBe("MFA_STEP_UP_REQUIRED");
  });
});

describe("R4-01 non-admin users", () => {
  it("are unaffected: no MFA still reaches their own company routes, admin routes stay ADMIN_REQUIRED", async () => {
    const t = await h.createTenant({ name: "R401Plain" });
    const own = await t.as.get(`/api/companies/${t.company.id}/accounts`);
    expect(own.status, own.text).toBe(200);
    const admin = await t.as.get("/api/admin/companies");
    expect(admin.status).toBe(403);
    expect(admin.body.code).toBe("ADMIN_REQUIRED");
  });
});
