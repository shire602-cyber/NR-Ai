/**
 * T-760: T-703 follow-ups.
 * (b) the row post and generate-return services re-run the link check inside their transaction
 *     (after the workpaper lock) and write nothing when it refuses; view links still get 403.
 * (c) the firm workpaper detail tells the client the caller firm's link level.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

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

async function workpaperWithRow(owner: Tenant, companyId: string) {
  const wp = await owner.as.post("/api/firm/vat-workpapers", {
    companyId,
    periodStart: "2026-07-01",
    periodEnd: "2026-09-30",
  });
  expect(wp.status, wp.text).toBe(201);
  const row = await owner.as.post(`/api/firm/vat-workpapers/${wp.body.id}/rows`, {
    rowCategory: "standard_sale",
    emirate: "dubai",
    taxableAmount: 100,
    vatAmount: 5,
  });
  expect(row.status, row.text).toBe(201);
  return { wpId: wp.body.id as string, rowId: row.body.id as string, userId: owner.user.id };
}

const n = async (sqlText: string, id: string) => (await h.sql<{ n: number }>(sqlText, [id]))[0].n;

describe("T-760 in-transaction link recheck", () => {
  it("row post: a refusing authorize callback writes nothing", async () => {
    const owner = await practice("T760a");
    const companyId = await linkedClient(owner, "T760 post client", "full");
    const { wpId, rowId, userId } = await workpaperWithRow(owner, companyId);
    const { postVatWorkpaperRowToLedger } =
      await import("../../server/services/firm-vat-workspace.service");
    await expect(
      postVatWorkpaperRowToLedger(wpId, rowId, userId, async () => {
        throw new Error("link no longer allows ledger.post");
      })
    ).rejects.toThrow("link no longer allows ledger.post");
    expect(
      await n(`SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1`, companyId)
    ).toBe(0);
    const [row] = await h.sql<{ journal_entry_id: string | null }>(
      `SELECT journal_entry_id FROM vat_workpaper_rows WHERE id = $1`,
      [rowId]
    );
    expect(row.journal_entry_id).toBeNull();
  });

  it("generate-return: a refusing authorize callback creates no VAT return", async () => {
    const owner = await practice("T760b");
    const companyId = await linkedClient(owner, "T760 return client", "full");
    const { wpId, userId } = await workpaperWithRow(owner, companyId);
    const prepared = await owner.as.patch(`/api/firm/vat-workpapers/${wpId}/status`, {
      status: "prepared",
    });
    expect(prepared.status, prepared.text).toBe(200);
    const { generateVatReturnFromWorkpaper } =
      await import("../../server/services/firm-vat-workspace.service");
    await expect(
      generateVatReturnFromWorkpaper(wpId, userId, async () => {
        throw new Error("link no longer allows tax.submit");
      })
    ).rejects.toThrow("link no longer allows tax.submit");
    expect(
      await n(`SELECT count(*)::int AS n FROM vat_returns WHERE company_id = $1`, companyId)
    ).toBe(0);
  });

  it("a view link still gets 403 on row post and generate-return, and the detail says so", async () => {
    const owner = await practice("T760c");
    const companyId = await linkedClient(owner, "T760 view client", "full");
    const { wpId, rowId } = await workpaperWithRow(owner, companyId);
    const base = `/api/firm/vat-workpapers/${wpId}`;
    expect((await owner.as.get(base)).body.accessLevel).toBe("full");

    await h.sql(`UPDATE firm_client_links SET access_level = 'view' WHERE company_id = $1`, [
      companyId,
    ]);
    const detail = await owner.as.get(base);
    expect(detail.status, detail.text).toBe(200);
    expect(detail.body.accessLevel).toBe("view");
    for (const call of [
      () => owner.as.post(`${base}/rows/${rowId}/post`, {}),
      () => owner.as.post(`${base}/generate-return`, {}),
    ]) {
      const res = await call();
      expect(res.status, res.text).toBe(403);
      expect(res.body.code).toBe("FIRM_LINK_READ_ONLY");
    }
  });
});

describe("T-760 the route's recheck callback refuses inside the service transaction", () => {
  async function setup(label: string) {
    const owner = await practice(label);
    const companyId = await linkedClient(owner, `${label} client`, "full");
    const wp = await workpaperWithRow(owner, companyId);
    const { resolveFirmContext } = await import("../../server/services/firm/scope");
    const { recheckLinkInTx } = await import("../../server/routes/firm-vat-workspace.routes");
    const ctx = (await resolveFirmContext({ id: owner.user.id }))!;
    return { owner, companyId, ctx, recheckLinkInTx, ...wp };
  }

  it("a link downgraded to view after the early check: row post writes nothing", async () => {
    const t = await setup("T760d");
    const { postVatWorkpaperRowToLedger } =
      await import("../../server/services/firm-vat-workspace.service");
    await h.sql(`UPDATE firm_client_links SET access_level = 'view' WHERE company_id = $1`, [
      t.companyId,
    ]);
    await expect(
      postVatWorkpaperRowToLedger(t.wpId, t.rowId, t.userId, (tx) =>
        t.recheckLinkInTx(t.ctx, t.companyId, "ledger.post", tx)
      )
    ).rejects.toMatchObject({ code: "FIRM_LINK_READ_ONLY" });
    expect(
      await n(`SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1`, t.companyId)
    ).toBe(0);
  });

  it("a link revoked after the early check: generate-return is a 404 and writes nothing", async () => {
    const t = await setup("T760e");
    const prepared = await t.owner.as.patch(`/api/firm/vat-workpapers/${t.wpId}/status`, {
      status: "prepared",
    });
    expect(prepared.status, prepared.text).toBe(200);
    const { generateVatReturnFromWorkpaper } =
      await import("../../server/services/firm-vat-workspace.service");
    await h.sql(
      `UPDATE firm_client_links SET status = 'revoked', revoked_at = now() WHERE company_id = $1`,
      [t.companyId]
    );
    await expect(
      generateVatReturnFromWorkpaper(t.wpId, t.userId, (tx) =>
        t.recheckLinkInTx(t.ctx, t.companyId, "tax.submit", tx)
      )
    ).rejects.toMatchObject({ statusCode: 404 });
    expect(
      await n(`SELECT count(*)::int AS n FROM vat_returns WHERE company_id = $1`, t.companyId)
    ).toBe(0);
  });
});
