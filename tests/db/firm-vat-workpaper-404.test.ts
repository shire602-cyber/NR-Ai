/**
 * T-091: a firm VAT workpaper outside the caller's client scope is a 404, never a 403
 * (AGENTS.md tenancy rule). A client of the caller's own firm that this staff member is not
 * assigned to, and a role without the maker/checker side, stay 403 (RBAC).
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
  it("answers 404 on every handler for a workpaper whose client the firm does not serve", async () => {
    const owner = await nrOwner();
    const client = await createClient(owner, "Wp404 Client LLC");
    const wp = await createWorkpaper(owner, client.id);
    const stranger = await h.createTenant({ name: "WpStranger" });
    const other = await createClient(owner, "Wp404 Other LLC");
    const foreign = await createWorkpaper(owner, other.id);
    const w = `${BASE}/${foreign.id}`;
    const row = await owner.as.post(`${w}/rows`, {
      rowCategory: "standard_sale",
      emirate: "dubai",
      taxableAmount: 100,
      vatAmount: 5,
    });
    expect(row.status, row.text).toBe(201);
    // Move it outside the firm (a plain SaaS tenant).
    await h.sql(`UPDATE vat_workpapers SET company_id = $2 WHERE id = $1`, [
      foreign.id,
      stranger.company.id,
    ]);
    const r0 = `${w}/rows/${row.body.id}`;
    const journalsBefore = await h.sql(`SELECT count(*)::int AS n FROM journal_entries`);

    for (const [method, path, body] of [
      ["GET", w, undefined],
      ["GET", `${w}/export`, undefined],
      ["POST", `${w}/recalculate`, {}],
      [
        "POST",
        `${w}/rows`,
        { rowCategory: "standard_sale", emirate: "dubai", taxableAmount: 1, vatAmount: 0 },
      ],
      ["PATCH", r0, { notes: "xt-probe" }],
      ["DELETE", r0, undefined],
      ["POST", `${r0}/post`, {}],
      ["GET", `${r0}/source`, undefined],
      [
        "POST",
        `${w}/scan`,
        {
          attachment: { fileName: "a.txt", mimeType: "text/plain", extractedText: "x" },
          draftRow: { rowCategory: "standard_expense", taxableAmount: 1, vatAmount: 0 },
        },
      ],
      ["GET", `${w}/attachments/${randomUUID()}/download`, undefined],
      ["POST", `${w}/pull-from-books`, {}],
      ["POST", `${w}/import-file`, { fileName: "a.xlsx", fileDataBase64: "AAAA" }],
      ["POST", `${w}/rows/bulk-status`, { to: "approved" }],
      ["POST", `${w}/generate-return`, {}],
      ["PATCH", `${w}/status`, { status: "prepared" }],
    ] as const) {
      const r = await owner.as.request(method, path, body);
      expect(r.status, `${method} ${path}: ${r.text}`).toBe(404);
      expect(r.text).not.toContain(stranger.company.id);
    }
    // Nothing was written: no ledger entry, the row is untouched.
    expect(await h.sql(`SELECT count(*)::int AS n FROM journal_entries`)).toEqual(journalsBefore);
    const kept = await h.sql<{ notes: string | null }>(
      `SELECT notes FROM vat_workpaper_rows WHERE workpaper_id = $1`,
      [foreign.id]
    );
    expect(kept).toHaveLength(1);
    expect(kept[0].notes).not.toBe("xt-probe");

    // Creating a workpaper for a company outside the firm is the same 404.
    const created = await owner.as.post(BASE, {
      companyId: stranger.company.id,
      periodStart: "2026-07-01",
      periodEnd: "2026-09-30",
    });
    expect(created.status, created.text).toBe(404);
    // A workpaper that does not exist answers identically to a foreign one.
    const missing = await owner.as.get(`${BASE}/${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(missing.body.message).toBe((await owner.as.get(w)).body.message);
    // The firm's own workpaper is still readable.
    expect((await owner.as.get(`${BASE}/${wp.id}`)).status).toBe(200);
  });

  it("answers 403 to own-firm staff who are not assigned the client (RBAC, not tenancy)", async () => {
    const owner = await nrOwner();
    const client = await createClient(owner, "Wp403 Unassigned LLC");
    const wp = await createWorkpaper(owner, client.id);
    const staff = await nrStaff("preparer", "WpUnassigned");
    const r = await staff.as.get(`${BASE}/${wp.id}`);
    expect(r.status, r.text).toBe(403);
    const create = await staff.as.post(BASE, {
      companyId: client.id,
      periodStart: "2026-10-01",
      periodEnd: "2026-12-31",
    });
    expect(create.status, create.text).toBe(403);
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
