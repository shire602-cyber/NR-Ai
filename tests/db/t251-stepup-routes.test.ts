/**
 * T-251: MFA step-up for team member removal, backup download and platform-admin writes.
 * A caller with MFA enabled needs a code verified within the step-up window (403
 * MFA_STEP_UP_REQUIRED, recovered with POST /api/auth/mfa/step-up); a caller without MFA
 * follows the existing policy (allowed: there is nothing to step up with).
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

async function enrol(t: Tenant, base: number): Promise<string> {
  const start = await t.as.post("/api/auth/mfa/enroll", {});
  expect(start.status, start.text).toBe(200);
  const secret = start.body.secret as string;
  const confirm = await t.as.post("/api/auth/mfa/enroll/confirm", {
    code: codeAt(secret, base, 0),
  });
  expect(confirm.status, confirm.text).toBe(200);
  return secret;
}

async function stepUpToken(t: Tenant, secret: string, base: number): Promise<string> {
  const res = await t.as.post("/api/auth/mfa/step-up", { code: codeAt(secret, base, 1) });
  expect(res.status, res.text).toBe(200);
  return res.body.token as string;
}

async function addMember(owner: Tenant, member: Tenant): Promise<string> {
  const [cu] = await h.sql(
    `INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer') RETURNING id`,
    [owner.company.id, member.user.id]
  );
  return cu.id as string;
}

describe("T-251 team member removal", () => {
  it("MFA user needs a step-up; a user without MFA is unchanged", async () => {
    const plain = await h.createTenant({ name: "T251Plain" });
    const plainMember = await h.createSecondTenant({ name: "T251PlainM" });
    const plainCu = await addMember(plain, plainMember);
    const ok = await plain.as.delete(`/api/companies/${plain.company.id}/team/${plainCu}`);
    expect(ok.status, ok.text).toBe(204);

    const owner = await h.createTenant({ name: "T251Team" });
    const member = await h.createSecondTenant({ name: "T251TeamM" });
    const cu = await addMember(owner, member);
    const base = Date.now();
    const secret = await enrol(owner, base);
    const url = `/api/companies/${owner.company.id}/team/${cu}`;

    const denied = await owner.as.delete(url);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("MFA_STEP_UP_REQUIRED");
    const mixed = await owner.as.delete(`/api/Companies/${owner.company.id}/TEAM/${cu}`);
    expect(mixed.status).toBe(403);
    expect(mixed.body.code).toBe("MFA_STEP_UP_REQUIRED");
    const [still] = await h.sql(`SELECT id FROM company_users WHERE id = $1`, [cu]);
    expect(still).toBeTruthy();

    const token = await stepUpToken(owner, secret, base);
    const allowed = await h.client(token).delete(url);
    expect(allowed.status, allowed.text).toBe(204);
  });
});

describe("T-251 backup download", () => {
  it("MFA user needs a step-up; a user without MFA is unchanged", async () => {
    const plain = await h.createTenant({ name: "T251BkPlain" });
    const pb = await plain.as.post(`/api/companies/${plain.company.id}/backups`, { name: "P" });
    expect(pb.status, pb.text).toBeLessThan(300);
    const pdl = await plain.as.get(`/api/backups/${pb.body.id}/download`);
    expect(pdl.status, pdl.text).toBe(200);

    const owner = await h.createTenant({ name: "T251Bk" });
    const created = await owner.as.post(`/api/companies/${owner.company.id}/backups`, {
      name: "B",
    });
    expect(created.status, created.text).toBeLessThan(300);
    const base = Date.now();
    const secret = await enrol(owner, base);
    const url = `/api/backups/${created.body.id}/download`;

    const denied = await owner.as.get(url);
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("MFA_STEP_UP_REQUIRED");
    const mixed = await owner.as.get(`/api/Backups/${created.body.id}/Download`);
    expect(mixed.status).toBe(403);
    expect(mixed.body.code).toBe("MFA_STEP_UP_REQUIRED");
    // An existing rule (backup restore) is covered by the same case-insensitive match.
    const restore = await owner.as.post(`/api/Backups/${created.body.id}/Restore`, {
      confirmRestore: true,
    });
    expect(restore.status).toBe(403);
    expect(restore.body.code).toBe("MFA_STEP_UP_REQUIRED");

    const token = await stepUpToken(owner, secret, base);
    const allowed = await h.client(token).get(url);
    expect(allowed.status, allowed.text).toBe(200);
  });
});

describe("T-251 platform admin writes", () => {
  it("MFA admin needs a step-up on writes, not reads; an admin without MFA is unchanged", async () => {
    const plain = await h.createTenant({ name: "T251AdmPlain", isAdmin: true });
    const ok = await plain.as.put("/api/admin/settings", { key: "t251.plain", value: "1" });
    expect(ok.status, ok.text).toBe(200);

    const admin = await h.createTenant({ name: "T251Adm", isAdmin: true });
    const base = Date.now();
    const secret = await enrol(admin, base);

    const read = await admin.as.get("/api/admin/companies");
    expect(read.status, read.text).toBe(200);

    const denied = await admin.as.put("/api/admin/settings", { key: "t251.mfa", value: "1" });
    expect(denied.status).toBe(403);
    expect(denied.body.code).toBe("MFA_STEP_UP_REQUIRED");
    const deniedDelete = await admin.as.delete(
      "/api/admin/users/00000000-0000-4000-8000-000000000000"
    );
    expect(deniedDelete.status).toBe(403);
    expect(deniedDelete.body.code).toBe("MFA_STEP_UP_REQUIRED");
    // Express routes are case-insensitive, so the gate must be too.
    const mixed = await admin.as.put("/api/Admin/settings", { key: "t251.mixed", value: "1" });
    expect(mixed.status).toBe(403);
    expect(mixed.body.code).toBe("MFA_STEP_UP_REQUIRED");
    const none = await h.sql(`SELECT 1 FROM admin_settings WHERE key = 't251.mfa'`);
    expect(none).toHaveLength(0);

    const token = await stepUpToken(admin, secret, base);
    const allowed = await h
      .client(token)
      .put("/api/admin/settings", { key: "t251.mfa", value: "1" });
    expect(allowed.status, allowed.text).toBe(200);
  });
});
