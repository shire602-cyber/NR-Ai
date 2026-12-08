/**
 * T-617: the client owner's link accessLevel caps firm-route writes.
 *
 * The company role policy skips /api/firm, so before this fix a practice with a "view" link could
 * still create invoices, post VAT rows and import journals in the client's books. Now a write route
 * needs companyRoleForLink(firmRole, link.accessLevel) to hold the company permission
 * (documents.write for drafts and receipts, ledger.post for journals); reads stay open.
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
  return { owner, firmId: firm.id };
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

const count = async (table: string, companyId: string) =>
  (
    await h.sql<{ n: number }>(`SELECT count(*)::int AS n FROM ${table} WHERE company_id = $1`, [
      companyId,
    ])
  )[0].n;

const invoiceBody = (companyIds: string[]) => ({
  companyIds,
  serviceDescription: "Advisory",
  amount: 10.01,
});

describe("T-617 firm routes honour the link accessLevel", () => {
  it("bulk invoices: a view link is refused with no draft, a bookkeeping link is allowed", async () => {
    const { owner } = await practice("T617a");
    const viewOnly = await linkedClient(owner, "T617 view client", "view");
    const bookkeeping = await linkedClient(owner, "T617 bookkeeping client", "bookkeeping");

    const denied = await owner.as.post("/api/firm/bulk/invoices", invoiceBody([viewOnly]));
    expect(denied.status, denied.text).toBe(403);
    expect(denied.body.code).toBe("FIRM_LINK_READ_ONLY");
    expect(await count("invoices", viewOnly)).toBe(0);

    // One view client in a mixed request refuses the whole request: nothing is created anywhere.
    const mixed = await owner.as.post(
      "/api/firm/bulk/invoices",
      invoiceBody([viewOnly, bookkeeping])
    );
    expect(mixed.status, mixed.text).toBe(403);
    expect(await count("invoices", bookkeeping)).toBe(0);

    const allowed = await owner.as.post("/api/firm/bulk/invoices", invoiceBody([bookkeeping]));
    expect(allowed.status, allowed.text).toBe(200);
    expect(allowed.body.results[0]).toMatchObject({ success: true });
    expect(await count("invoices", bookkeeping)).toBe(1);
  });

  it("VAT row posting: a view link is refused with no journal, a bookkeeping link is not", async () => {
    const { owner } = await practice("T617b");
    // A view link cannot create a workpaper (T-703), so the row is built under bookkeeping first.
    const viewOnly = await linkedClient(owner, "T617 vat view", "bookkeeping");
    const bookkeeping = await linkedClient(owner, "T617 vat bookkeeping", "bookkeeping");

    const rowPost = async (companyId: string, downgrade = false) => {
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
      if (downgrade) {
        await h.sql(`UPDATE firm_client_links SET access_level = 'view' WHERE company_id = $1`, [
          companyId,
        ]);
      }
      return owner.as.post(`/api/firm/vat-workpapers/${wp.body.id}/rows/${row.body.id}/post`, {});
    };

    const denied = await rowPost(viewOnly, true);
    expect(denied.status, denied.text).toBe(403);
    expect(denied.body.code).toBe("FIRM_LINK_READ_ONLY");
    expect(await count("journal_entries", viewOnly)).toBe(0);

    const allowed = await rowPost(bookkeeping);
    expect(allowed.body?.code).not.toBe("FIRM_LINK_READ_ONLY");
    expect(allowed.status, allowed.text).toBe(200);
  });

  it("read-only firm views stay open on a view link, and lowering the level takes effect at once", async () => {
    const { owner } = await practice("T617c");
    const companyId = await linkedClient(owner, "T617 read client", "bookkeeping");
    await h.sql(`UPDATE firm_client_links SET access_level = 'view' WHERE company_id = $1`, [
      companyId,
    ]);

    const read = await owner.as.get("/api/firm/bulk/bank-import-status");
    expect(read.status, read.text).toBe(200);
    expect(read.body.map((r: { companyId: string }) => r.companyId)).toContain(companyId);

    const write = await owner.as.post("/api/firm/bulk/invoices", invoiceBody([companyId]));
    expect(write.status, write.text).toBe(403);
    expect(write.body.code).toBe("FIRM_LINK_READ_ONLY");
  });
  async function workpaperFor(owner: Tenant, companyId: string) {
    const wp = await owner.as.post("/api/firm/vat-workpapers", {
      companyId,
      periodStart: "2026-07-01",
      periodEnd: "2026-09-30",
    });
    expect(wp.status, wp.text).toBe(201);
    return wp.body.id as string;
  }

  it("generate-return: view and bookkeeping links are refused with no vat_returns row, full is allowed", async () => {
    const { owner } = await practice("T617d");
    const viewOnly = await linkedClient(owner, "T617 gen view", "bookkeeping");
    const bookkeeping = await linkedClient(owner, "T617 gen bookkeeping", "bookkeeping");
    const full = await linkedClient(owner, "T617 gen full", "full");

    for (const companyId of [viewOnly, bookkeeping]) {
      const wpId = await workpaperFor(owner, companyId);
      if (companyId === viewOnly) {
        // The workpaper is made while the link allows it, then the client lowers the link.
        await h.sql(`UPDATE firm_client_links SET access_level = 'view' WHERE company_id = $1`, [
          companyId,
        ]);
      }
      const denied = await owner.as.post(`/api/firm/vat-workpapers/${wpId}/generate-return`, {});
      expect(denied.status, denied.text).toBe(403);
      expect(denied.body.code).toBe("FIRM_LINK_READ_ONLY");
      expect(await count("vat_returns", companyId)).toBe(0);
    }

    const wpId = await workpaperFor(owner, full);
    await h.sql(`UPDATE vat_workpapers SET status = 'prepared' WHERE id = $1`, [wpId]);
    const allowed = await owner.as.post(`/api/firm/vat-workpapers/${wpId}/generate-return`, {});
    expect(allowed.body?.code).not.toBe("FIRM_LINK_READ_ONLY");
    expect(allowed.status, allowed.text).toBe(200);
    expect(await count("vat_returns", full)).toBe(1);
  });

  it("row delete: a posted row on a view link is refused and nothing is reversed", async () => {
    const { owner } = await practice("T617e");
    const companyId = await linkedClient(owner, "T617 del client", "bookkeeping");
    const wpId = await workpaperFor(owner, companyId);
    const row = await owner.as.post(`/api/firm/vat-workpapers/${wpId}/rows`, {
      rowCategory: "standard_sale",
      emirate: "dubai",
      taxableAmount: 100,
      vatAmount: 5,
    });
    expect(row.status, row.text).toBe(201);
    const posted = await owner.as.post(
      `/api/firm/vat-workpapers/${wpId}/rows/${row.body.id}/post`,
      {}
    );
    expect(posted.status, posted.text).toBe(200);
    const before = await count("journal_entries", companyId);

    await h.sql(`UPDATE firm_client_links SET access_level = 'view' WHERE company_id = $1`, [
      companyId,
    ]);
    const denied = await owner.as.delete(`/api/firm/vat-workpapers/${wpId}/rows/${row.body.id}`);
    expect(denied.status, denied.text).toBe(403);
    expect(denied.body.code).toBe("FIRM_LINK_READ_ONLY");
    expect(await count("journal_entries", companyId)).toBe(before);
    const [still] = await h.sql<{ n: number }>(
      `SELECT count(*)::int AS n FROM vat_workpaper_rows WHERE id = $1`,
      [row.body.id]
    );
    expect(still.n).toBe(1);
  });

  it("journal-import: a view link is refused with no journal written", async () => {
    const { owner } = await practice("T617f");
    const viewOnly = await linkedClient(owner, "T617 import view", "view");
    const csv = [
      "company,entry_ref,date,account_code,description,debit,credit",
      `${viewOnly},T617-1,2026-10-01,1020,Opening cash,75,`,
      `${viewOnly},T617-1,2026-10-01,3010,Opening capital,,75`,
    ].join("\n");
    const denied = await owner.as.post("/api/firm/bulk/journal-import", { csv });
    expect(denied.status, denied.text).toBe(403);
    expect(denied.body.code).toBe("FIRM_LINK_READ_ONLY");
    expect(await count("journal_entries", viewOnly)).toBe(0);
  });

  it("a revoked link is refused with no write", async () => {
    const { owner } = await practice("T617g");
    const companyId = await linkedClient(owner, "T617 revoked client", "full");
    await h.sql(`UPDATE firm_client_links SET status = 'revoked' WHERE company_id = $1`, [
      companyId,
    ]);
    const res = await owner.as.post("/api/firm/bulk/invoices", invoiceBody([companyId]));
    // Pin both: the revoked client is no longer in the firm's scope (403, not a 404 or a 500).
    expect(res.status, res.text).toBe(403);
    expect(res.body.code).toBe("BULK_COMPANY_FORBIDDEN");
    expect(await count("invoices", companyId)).toBe(0);
  });
});
