/**
 * T-785 / T-786: firm-link and engagement follow-ups.
 * (a) the three VAT workspace write routes pass an in-transaction link recheck to the service;
 *     a link revoked after the route's early check refuses and writes nothing.
 * (b) deleting an unposted row also runs the recheck.
 * (c) a lost adoption race on the NULL-firm engagement falls through to an insert.
 * T-786: only the NR firm adopts legacy NULL-firm engagements.
 */
import { describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";

process.env.FIRM_EXTERNAL_PRACTICES = "true";

// Runs once, just before the real service call, so a test can change the link after the
// route's early check and before the transaction starts.
const hook = vi.hoisted(() => ({
  before: null as null | (() => Promise<void>),
  seen: [] as string[],
}));

vi.mock("../../server/services/firm-vat-workspace.service", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../server/services/firm-vat-workspace.service")>();
  const wrap =
    <A extends unknown[]>(name: string, cbIndex: number, fn: (...a: A) => Promise<unknown>) =>
    async (...args: A) => {
      hook.seen.push(`${name}:${typeof args[cbIndex]}`);
      const before = hook.before;
      hook.before = null;
      if (before) await before();
      return fn(...args);
    };
  return {
    ...real,
    postVatWorkpaperRowToLedger: wrap("post", 3, real.postVatWorkpaperRowToLedger as never),
    deleteVatWorkpaperRow: wrap("delete", 2, real.deleteVatWorkpaperRow as never),
    generateVatReturnFromWorkpaper: wrap(
      "generate",
      2,
      real.generateVatReturnFromWorkpaper as never
    ),
  };
});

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

async function link(owner: Tenant, client: Tenant) {
  const sent = await owner.as.post("/api/firm/client-links", {
    inviteeEmail: client.email,
    accessLevel: "full",
  });
  expect(sent.status, sent.text).toBe(201);
  const accepted = await client.as.post(`/api/firm-invitations/${sent.body.link.id}/accept`, {
    companyId: client.company.id,
  });
  expect(accepted.status, accepted.text).toBe(200);
}

const revoke = (companyId: string) =>
  h.sql(
    `UPDATE firm_client_links SET status = 'revoked', revoked_at = now() WHERE company_id = $1`,
    [companyId]
  );

async function workpaperWithRow(label: string) {
  const { owner } = await practice(label);
  const client = await h.createTenant({ name: `${label} client` });
  await link(owner, client);
  const wp = await owner.as.post("/api/firm/vat-workpapers", {
    companyId: client.company.id,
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
  return {
    owner,
    companyId: client.company.id,
    wpId: wp.body.id as string,
    rowId: row.body.id as string,
  };
}

const count = async (sqlText: string, id: string) =>
  (await h.sql<{ n: number }>(sqlText, [id]))[0].n;

describe("T-785a/b route wiring of the in-transaction link recheck", () => {
  it("row post passes a callback that refuses after a revoke; nothing is written", async () => {
    const t = await workpaperWithRow("T785post");
    hook.seen.length = 0;
    hook.before = () => revoke(t.companyId);
    const res = await t.owner.as.post(
      `/api/firm/vat-workpapers/${t.wpId}/rows/${t.rowId}/post`,
      {}
    );
    expect(hook.seen).toContain("post:function");
    expect(res.status, res.text).toBe(404);
    expect(
      await count(
        `SELECT count(*)::int AS n FROM journal_entries WHERE company_id = $1`,
        t.companyId
      )
    ).toBe(0);
  });

  it("row delete (unposted row) passes a callback that refuses after a revoke; the row stays", async () => {
    const t = await workpaperWithRow("T785del");
    hook.seen.length = 0;
    hook.before = () => revoke(t.companyId);
    const res = await t.owner.as.delete(`/api/firm/vat-workpapers/${t.wpId}/rows/${t.rowId}`);
    expect(hook.seen).toContain("delete:function");
    expect(res.status, res.text).toBe(404);
    expect(
      await count(`SELECT count(*)::int AS n FROM vat_workpaper_rows WHERE id = $1`, t.rowId)
    ).toBe(1);
  });

  it("generate-return passes a callback that refuses after a revoke; no VAT return", async () => {
    const t = await workpaperWithRow("T785gen");
    const prepared = await t.owner.as.patch(`/api/firm/vat-workpapers/${t.wpId}/status`, {
      status: "prepared",
    });
    expect(prepared.status, prepared.text).toBe(200);
    hook.seen.length = 0;
    hook.before = () => revoke(t.companyId);
    const res = await t.owner.as.post(`/api/firm/vat-workpapers/${t.wpId}/generate-return`, {});
    expect(hook.seen).toContain("generate:function");
    expect(res.status, res.text).toBe(404);
    expect(
      await count(`SELECT count(*)::int AS n FROM vat_returns WHERE company_id = $1`, t.companyId)
    ).toBe(0);
  });
});

describe("T-785c / T-786 engagement adoption", () => {
  it("T-786: an external firm linking a legacy NULL-firm client gets its own engagement", async () => {
    const b = await practice("T786B");
    const client = await h.createTenant({ name: "T786 legacy client" });
    const companyId = client.company.id;
    await h.sql(`DELETE FROM engagements WHERE company_id = $1`, [companyId]);
    const [legacy] = await h.sql<{ id: string }>(
      `INSERT INTO engagements (company_id, firm_id, engagement_type, status, start_date, services_included, monthly_fee)
       VALUES ($1, NULL, 'full_service', 'active', now(), $2, 500) RETURNING id`,
      [companyId, JSON.stringify(["vat", "bookkeeping", "accounting"])]
    );
    await link(b.owner, client);

    const res = await b.owner.as.put(`/api/firm/clients/${companyId}`, { serviceScope: ["vat"] });
    expect(res.status, res.text).toBe(200);
    const rows = await h.sql<{ id: string; firm_id: string | null; services_included: string }>(
      `SELECT id, firm_id, services_included FROM engagements WHERE company_id = $1`,
      [companyId]
    );
    const nr = rows.find((r) => r.id === legacy.id)!;
    expect(nr.firm_id).toBeNull();
    expect(JSON.parse(nr.services_included)).toEqual(["vat", "bookkeeping", "accounting"]);
    const own = rows.filter((r) => r.firm_id === b.firmId);
    expect(own).toHaveLength(1);
    expect(JSON.parse(own[0].services_included)).toEqual(["vat"]);
  });

  it("T-785c: losing the adoption race inserts the firm's own row instead of saving nothing", async () => {
    const other = await practice("T785cOther");
    const client = await h.createTenant({ name: "T785c client" });
    const companyId = client.company.id;
    await h.sql(`DELETE FROM engagements WHERE company_id = $1`, [companyId]);
    await h.sql(
      `INSERT INTO engagements (company_id, firm_id, engagement_type, status, start_date, services_included)
       VALUES ($1, NULL, 'full_service', 'active', now(), $2)`,
      [companyId, JSON.stringify(["vat", "bookkeeping", "accounting"])]
    );
    const { NR_FIRM_ID } = await import("../../server/services/firm/scope");
    const { upsertClientServicePlan } = await import("../../server/routes/firm/shared");
    const { db } = await import("../../server/db");

    // Another writer adopts the NULL-firm row after our select and before our update.
    const exec = {
      insert: db.insert.bind(db),
      update: db.update.bind(db),
      select: (...a: unknown[]) => {
        const q = (db.select as (...x: unknown[]) => any)(...a);
        return {
          from: (t: unknown) => {
            const f = q.from(t);
            return {
              where: (w: unknown) => {
                const wq = f.where(w);
                return {
                  orderBy: (...o: unknown[]) => {
                    const oq = wq.orderBy(...o);
                    return {
                      limit: async (n: number) => {
                        const r = await oq.limit(n);
                        await h.sql(
                          `UPDATE engagements SET firm_id = $2 WHERE company_id = $1 AND firm_id IS NULL`,
                          [companyId, other.firmId]
                        );
                        return r;
                      },
                    };
                  },
                };
              },
            };
          },
        };
      },
    } as never;

    const plan = await upsertClientServicePlan(
      companyId,
      client.user.id,
      ["vat"],
      NR_FIRM_ID,
      exec
    );
    expect(plan.servicesIncluded).toEqual(["vat"]);
    const rows = await h.sql<{ firm_id: string; services_included: string }>(
      `SELECT firm_id, services_included FROM engagements WHERE company_id = $1`,
      [companyId]
    );
    const mine = rows.find((r) => r.firm_id === NR_FIRM_ID)!;
    expect(JSON.parse(mine.services_included)).toEqual(["vat"]);
    const theirs = rows.find((r) => r.firm_id === other.firmId)!;
    expect(JSON.parse(theirs.services_included)).toEqual(["vat", "bookkeeping", "accounting"]);
  });
});
