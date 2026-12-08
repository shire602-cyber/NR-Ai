/**
 * T-699 / T-703: the firm VAT workspace.
 *
 * T-699: every write route declares its maker-checker side; an undeclared write is refused.
 * T-703: a "view" client link is read-only (no workpaper preparation, review, filing or locking);
 * reads stay open, a company outside the firm stays a 404, and the firm client PUT route cannot
 * edit a view-linked client's company data.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

// An external practice (its own firm row and client links) is the one a client owner can limit.
process.env.FIRM_EXTERNAL_PRACTICES = "true";

const h = useHarness();

async function practice(label: string) {
  const owner = await h.createTenant({ name: `${label} owner`, emailVerified: true });
  const [firm] = await h.sql<{ id: string }>(
    `INSERT INTO firms (name, slug, status, is_nr) VALUES ($1, $2, 'active', false) RETURNING id`,
    [`${label} practice`, `${label.toLowerCase()}-${owner.user.id.slice(0, 8)}`]
  );
  await h.sql(`INSERT INTO firm_members (firm_id, user_id, role) VALUES ($1, $2, 'firm_owner')`, [
    firm.id,
    owner.user.id,
  ]);
  return owner;
}

async function linkedClient(owner: Tenant, name: string, accessLevel: string) {
  const client = await h.createTenant({ name });
  const sent = await owner.as.post("/api/firm/client-links", {
    inviteeEmail: client.email,
    accessLevel,
  });
  expect(sent.status, sent.text).toBe(201);
  const accepted = await client.as.post(`/api/firm-invitations/${sent.body.link.id}/accept`, {
    companyId: client.company.id,
  });
  expect(accepted.status, accepted.text).toBe(200);
  return client.company.id;
}

const setLevel = (companyId: string, level: string) =>
  h.sql(`UPDATE firm_client_links SET access_level = $2 WHERE company_id = $1`, [companyId, level]);

const rowBody = {
  rowCategory: "standard_sale",
  emirate: "dubai",
  taxableAmount: 100,
  vatAmount: 5,
};

/** A workpaper with one row, built while the link allows writes; the caller then lowers the link. */
async function workpaperWithRow(owner: Tenant, companyId: string) {
  const wp = await owner.as.post("/api/firm/vat-workpapers", {
    companyId,
    periodStart: "2026-07-01",
    periodEnd: "2026-09-30",
  });
  expect(wp.status, wp.text).toBe(201);
  const row = await owner.as.post(`/api/firm/vat-workpapers/${wp.body.id}/rows`, rowBody);
  expect(row.status, row.text).toBe(201);
  return { wpId: wp.body.id as string, rowId: row.body.id as string };
}

const count = async (table: string, where: string, id: string) =>
  (
    await h.sql<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE ${where} = $1`, [id])
  )[0].n;

describe("T-703 a view client link is read-only on the firm VAT workspace", () => {
  it("every workpaper write is refused with FIRM_LINK_READ_ONLY and changes nothing; reads stay open", async () => {
    const owner = await practice("T703a");
    const companyId = await linkedClient(owner, "T703 view client", "bookkeeping");
    const { wpId, rowId } = await workpaperWithRow(owner, companyId);
    const base = `/api/firm/vat-workpapers/${wpId}`;
    await setLevel(companyId, "view");

    const writes: Array<[string, () => Promise<{ status: number; text: string; body: any }>]> = [
      [
        "create workpaper",
        () =>
          owner.as.post("/api/firm/vat-workpapers", {
            companyId,
            periodStart: "2026-10-01",
            periodEnd: "2026-12-31",
          }),
      ],
      [
        "scan",
        () =>
          owner.as.post(`${base}/scan`, {
            attachment: { fileName: "a.txt", mimeType: "text/plain", extractedText: "invoice" },
            draftRow: { rowCategory: "standard_expense" },
          }),
      ],
      ["pull-from-books", () => owner.as.post(`${base}/pull-from-books`, {})],
      [
        "import-file",
        () =>
          owner.as.post(`${base}/import-file`, {
            fileName: "a.xlsx",
            fileDataBase64: "AA==",
          }),
      ],
      ["row add", () => owner.as.post(`${base}/rows`, rowBody)],
      ["row bulk add", () => owner.as.post(`${base}/rows/bulk`, { rows: [rowBody] })],
      ["row patch", () => owner.as.patch(`${base}/rows/${rowId}`, { notes: "x" })],
      ["bulk-status", () => owner.as.post(`${base}/rows/bulk-status`, { to: "approved" })],
      ["row post", () => owner.as.post(`${base}/rows/${rowId}/post`, {})],
      ["row delete", () => owner.as.delete(`${base}/rows/${rowId}`)],
      ["recalculate", () => owner.as.post(`${base}/recalculate`, {})],
      ["status", () => owner.as.patch(`${base}/status`, { status: "prepared" })],
      ["generate-return", () => owner.as.post(`${base}/generate-return`, {})],
    ];
    for (const [name, call] of writes) {
      const res = await call();
      expect(res.status, `${name}: ${res.text}`).toBe(403);
      expect(res.body.code, name).toBe("FIRM_LINK_READ_ONLY");
    }
    expect(await count("vat_workpapers", "company_id", companyId)).toBe(1);
    expect(await count("vat_workpaper_rows", "workpaper_id", wpId)).toBe(1);
    expect(await count("vat_returns", "company_id", companyId)).toBe(0);
    expect(await count("journal_entries", "company_id", companyId)).toBe(0);

    const list = await owner.as.get(`/api/firm/vat-workpapers?companyId=${companyId}`);
    expect(list.status, list.text).toBe(200);
    const detail = await owner.as.get(base);
    expect(detail.status, detail.text).toBe(200);
    const exported = await owner.as.get(`${base}/export`);
    expect(exported.status, exported.text).toBe(200);
  });

  it("a full link keeps the preparer and reviewer flows working", async () => {
    const owner = await practice("T703b");
    const companyId = await linkedClient(owner, "T703 full client", "full");
    const { wpId, rowId } = await workpaperWithRow(owner, companyId);
    const base = `/api/firm/vat-workpapers/${wpId}`;

    const patched = await owner.as.patch(`${base}/rows/${rowId}`, { notes: "checked" });
    expect(patched.status, patched.text).toBe(200);
    const prepared = await owner.as.patch(`${base}/status`, { status: "prepared" });
    expect(prepared.status, prepared.text).toBe(200);
    const generated = await owner.as.post(`${base}/generate-return`, {});
    expect(generated.status, generated.text).toBe(200);
    const removed = await owner.as.delete(`${base}/rows/${rowId}`);
    expect([200, 409], removed.text).toContain(removed.status);
    expect(removed.body?.code).not.toBe("FIRM_LINK_READ_ONLY");
  });

  it("a company outside the firm is a 404, not a link refusal", async () => {
    const owner = await practice("T703c");
    const other = await h.createTenant({ name: "T703 stranger" });
    const created = await owner.as.post("/api/firm/vat-workpapers", {
      companyId: other.company.id,
      periodStart: "2026-07-01",
      periodEnd: "2026-09-30",
    });
    expect(created.status, created.text).toBe(404);
    expect(created.body?.code).not.toBe("FIRM_LINK_READ_ONLY");
  });

  it("PUT /firm/clients/:companyId cannot edit a view-linked client's company data", async () => {
    const owner = await practice("T703d");
    const companyId = await linkedClient(owner, "T703 edit client", "bookkeeping");
    await setLevel(companyId, "view");
    const before = (
      await h.sql<{ name: string }>(`SELECT name FROM companies WHERE id = $1`, [companyId])
    )[0].name;

    const denied = await owner.as.put(`/api/firm/clients/${companyId}`, {
      name: "Renamed by firm",
    });
    expect(denied.status, denied.text).toBe(403);
    expect(denied.body.code).toBe("FIRM_LINK_READ_ONLY");
    const after = (
      await h.sql<{ name: string }>(`SELECT name FROM companies WHERE id = $1`, [companyId])
    )[0].name;
    expect(after).toBe(before);

    await setLevel(companyId, "bookkeeping");
    const allowed = await owner.as.put(`/api/firm/clients/${companyId}`, {
      name: "Renamed by firm",
    });
    expect(allowed.status, allowed.text).toBe(200);
  });
});

describe("T-699 maker-checker sides are declared per route", () => {
  it("an undeclared write path is refused, not treated as a maker-side write", async () => {
    const owner = await practice("T699a");
    const companyId = await linkedClient(owner, "T699 client", "full");
    const { wpId } = await workpaperWithRow(owner, companyId);
    const res = await owner.as.post(`/api/firm/vat-workpapers/${wpId}/not-declared`, {});
    expect(res.status, res.text).toBe(403);
    expect(res.body.code).toBe("FIRM_WORKPAPER_SIDE_UNDECLARED");
  });

  it("the reviewer-side codes are unchanged for a preparer", async () => {
    const TRN = "100000000000003";
    const nrOwner = await h.createTenant({ name: "T699Owner", firmRole: "firm_owner" });
    const preparer = await h.createTenant({ name: "T699Preparer" });
    await h.sql(`UPDATE users SET firm_role = 'preparer' WHERE id = $1`, [preparer.user.id]);
    const client = await nrOwner.as.post("/api/firm/clients", {
      name: "T699 Client LLC",
      trnVatNumber: TRN,
    });
    expect(client.status, client.text).toBe(201);
    const assigned = await nrOwner.as.post(`/api/firm/clients/${client.body.id}/assign-staff`, {
      staffUserId: preparer.user.id,
      action: "assign",
    });
    expect(assigned.status, assigned.text).toBe(200);
    const created = await preparer.as.post("/api/firm/vat-workpapers", {
      companyId: client.body.id,
      periodStart: "2026-07-01",
      periodEnd: "2026-09-30",
    });
    expect(created.status, created.text).toBe(201);
    const base = `/api/firm/vat-workpapers/${created.body.id}`;

    const row = await preparer.as.post(`${base}/rows`, rowBody);
    expect(row.status, row.text).toBe(201);
    const review = await preparer.as.post(`${base}/generate-return`, {});
    expect(review.status, review.text).toBe(403);
    expect(review.body.code).toBe("FIRM_WORKPAPER_REVIEW_DENIED");
    const file = await preparer.as.patch(`${base}/status`, { status: "prepared" });
    expect(file.status, file.text).toBe(200);
    const reviewed = await preparer.as.patch(`${base}/status`, { status: "reviewed" });
    expect(reviewed.status, reviewed.text).toBe(403);
    expect(reviewed.body.code).toBe("FIRM_WORKPAPER_REVIEW_DENIED");
  });
});
