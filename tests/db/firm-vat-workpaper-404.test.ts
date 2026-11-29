/**
 * T-091: a firm VAT workpaper outside the caller's client scope is a 404, never a 403
 * (AGENTS.md tenancy rule). A firm role that lacks the maker/checker side on a client the
 * firm does serve stays a 403 (RBAC), and the body does not reveal that the row exists.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const BASE = "/api/firm/vat-workpapers";

async function nrOwner() {
  return h.createTenant({ name: "WpOwner", firmRole: "firm_owner" });
}

async function nrStaff(role: string, name: string) {
  const t = await h.createTenant({ name });
  await h.sql(`UPDATE users SET firm_role = $2 WHERE id = $1`, [t.user.id, role]);
  return t;
}

async function createClient(owner: Tenant, name: string) {
  const r = await owner.as.post("/api/firm/clients", { name });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string };
}

async function createWorkpaper(owner: Tenant, companyId: string) {
  const r = await owner.as.post(BASE, {
    companyId,
    periodStart: "2026-07-01",
    periodEnd: "2026-09-30",
  });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string };
}

describe("T-091 firm VAT workpaper tenancy", () => {
  it("answers 404 for a workpaper whose client the caller's firm does not serve", async () => {
    const owner = await nrOwner();
    const client = await createClient(owner, "Wp404 Client LLC");
    const wp = await createWorkpaper(owner, client.id);
    // Same row shape, but its company is outside the firm (a plain SaaS tenant).
    const stranger = await h.createTenant({ name: "WpStranger" });
    const other = await createClient(owner, "Wp404 Other LLC");
    const foreign = await createWorkpaper(owner, other.id);
    await h.sql(`UPDATE vat_workpapers SET company_id = $2 WHERE id = $1`, [
      foreign.id,
      stranger.company.id,
    ]);

    for (const [method, path, body] of [
      ["GET", `${BASE}/${foreign.id}`, undefined],
      ["GET", `${BASE}/${foreign.id}/export`, undefined],
      ["POST", `${BASE}/${foreign.id}/recalculate`, {}],
    ] as const) {
      const r = await owner.as.request(method, path, body);
      expect(r.status, `${method} ${path}: ${r.text}`).toBe(404);
      expect(r.text).not.toContain(stranger.company.id);
    }
    // Creating a workpaper for a company outside the firm is the same 404.
    const created = await owner.as.post(BASE, {
      companyId: stranger.company.id,
      periodStart: "2026-07-01",
      periodEnd: "2026-09-30",
    });
    expect(created.status, created.text).toBe(404);
    // A workpaper that does not exist answers identically.
    const missing = await owner.as.get(`${BASE}/${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(missing.body.message).toBe((await owner.as.get(`${BASE}/${foreign.id}`)).body.message);
    // The firm's own workpaper is still readable.
    expect((await owner.as.get(`${BASE}/${wp.id}`)).status).toBe(200);
  });

  it("answers 404 to firm staff who are not assigned the client", async () => {
    const owner = await nrOwner();
    const client = await createClient(owner, "Wp404 Unassigned LLC");
    const wp = await createWorkpaper(owner, client.id);
    const staff = await nrStaff("preparer", "WpUnassigned");
    const r = await staff.as.get(`${BASE}/${wp.id}`);
    expect(r.status, r.text).toBe(404);
  });

  it("keeps RBAC at 403 for a role without the maker side on a client the firm serves", async () => {
    const owner = await nrOwner();
    const client = await createClient(owner, "Wp403 Viewer LLC");
    const wp = await createWorkpaper(owner, client.id);
    const viewer = await nrStaff("viewer", "WpViewer");
    const assigned = await owner.as.post(`/api/firm/clients/${client.id}/assign-staff`, {
      staffUserId: viewer.user.id,
      action: "assign",
    });
    expect(assigned.status, assigned.text).toBe(200);
    expect((await viewer.as.get(`${BASE}/${wp.id}`)).status).toBe(200);
    const write = await viewer.as.post(`${BASE}/${wp.id}/recalculate`, {});
    expect(write.status, write.text).toBe(403);
  });
});
