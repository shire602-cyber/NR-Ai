/**
 * T-134: tax sign-off routes were gated only on documents.write, so an employee or bookkeeper
 * could review, file or lock a VAT workpaper, add a VAT autopilot adjustment and keep or delete
 * the tax return archive. All now need tax.submit (owner, admin, accountant).
 *
 * Denial source: the central policy deny carries details.permissions; the in-route guard (the
 * workpaper status route, whose permission depends on the target status) carries details.permission
 * only. Employee and bookkeeper pass the central documents.write rule, so reaching the in-route
 * guard proves the new assertion, not the central rule.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function addMember(t: Tenant, role: string, name: string): Promise<Tenant> {
  const m = await h.createSecondTenant({ name });
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
    t.company.id,
    m.user.id,
    role,
  ]);
  return m;
}

type Res = { status: number; body: any; text: string };

function deniedCentral(r: Res) {
  expect(r.status, r.text).toBe(403);
  expect(r.body.code).toBe("PERMISSION_DENIED");
  expect(r.body.details?.permissions).toEqual(["tax.submit"]);
}

function deniedInRoute(r: Res) {
  expect(r.status, r.text).toBe(403);
  expect(r.body.code).toBe("PERMISSION_DENIED");
  expect(r.body.details?.permissions).toBeUndefined();
  expect(r.body.details?.permission).toBe("tax.submit");
}

const WEAK_ROLES = ["employee", "bookkeeper"] as const;

describe("T-134(1) VAT workpaper status transitions", () => {
  async function workpaper(t: Tenant, status: string, preparedBy?: string) {
    const wp = await t.as.post(`/api/companies/${t.company.id}/vat-workpapers`, {
      periodStart: "2026-07-01",
      periodEnd: "2026-09-30",
    });
    expect(wp.status, wp.text).toBe(201);
    await h.sql(`UPDATE vat_workpapers SET status = $2, prepared_by = $3 WHERE id = $1`, [
      wp.body.id,
      status,
      preparedBy ?? t.user.id,
    ]);
    return `/api/companies/${t.company.id}/vat-workpapers/${wp.body.id}/status`;
  }
  const idOf = (url: string) => url.split("/")[5];
  async function statusOf(url: string): Promise<string> {
    const [r] = await h.sql<{ status: string }>(`SELECT status FROM vat_workpapers WHERE id = $1`, [
      idOf(url),
    ]);
    return r.status;
  }

  it("[T-134] employee and bookkeeper cannot review, file, lock or un-review", async () => {
    const t = await h.createTenant({ name: "WpDeny" });
    for (const role of WEAK_ROLES) {
      const m = await addMember(t, role, `WpDeny${role}`);
      const cases: Array<[string, string]> = [
        ["prepared", "reviewed"],
        ["reviewed", "filed"],
        ["filed", "locked"],
        ["reviewed", "prepared"],
        ["prepared", "generated"], // legacy alias of reviewed
      ];
      for (const [from, to] of cases) {
        const url = await workpaper(t, from);
        deniedInRoute(await m.as.patch(url, { status: to }));
        expect(await statusOf(url)).toBe(from);
      }
    }
  });

  it("[T-134] employee and bookkeeper keep the non-sign-off moves (draft <-> prepared)", async () => {
    const t = await h.createTenant({ name: "WpKeep" });
    for (const role of WEAK_ROLES) {
      const m = await addMember(t, role, `WpKeep${role}`);
      const url = await workpaper(t, "draft");
      const up = await m.as.patch(url, { status: "prepared" });
      expect(up.status, up.text).toBe(200);
      const down = await m.as.patch(url, { status: "draft" });
      expect(down.status, down.text).toBe(200);
    }
  });

  it("[T-134] accountant and owner review, un-review and lock; filing passes the guard", async () => {
    const t = await h.createTenant({ name: "WpOk" });
    const preparer = await addMember(t, "bookkeeper", "WpPreparer");
    const accountant = await addMember(t, "accountant", "WpAcct");
    for (const actor of [accountant, t]) {
      const url = await workpaper(t, "prepared", preparer.user.id);
      const rev = await actor.as.patch(url, { status: "reviewed" });
      expect(rev.status, rev.text).toBe(200);
      const un = await actor.as.patch(url, { status: "prepared" });
      expect(un.status, un.text).toBe(200);
      expect(await statusOf(url)).toBe("prepared");
      // Past the permission guard: the business rule answers (no generated return), not a 403.
      await h.sql(`UPDATE vat_workpapers SET status = 'reviewed', reviewed_by = $2 WHERE id = $1`, [
        idOf(url),
        preparer.user.id,
      ]);
      const filed = await actor.as.patch(url, { status: "filed" });
      expect(filed.status, filed.text).toBe(409);
      expect(filed.body.code).toBe("RETURN_NOT_GENERATED");
      const lockUrl = await workpaper(t, "filed");
      const locked = await actor.as.patch(lockUrl, { status: "locked" });
      expect(locked.status, locked.text).toBe(200);
    }
  });

  it("[T-134] a stranger gets 404, not 403", async () => {
    const t = await h.createTenant({ name: "WpStrangerOwner" });
    const url = await workpaper(t, "prepared");
    const outsider = await h.createSecondTenant({ name: "WpStranger" });
    const r = await outsider.as.patch(url, { status: "reviewed" });
    expect(r.status, r.text).toBe(404);
  });
});

describe("T-134(2) VAT autopilot adjustments", () => {
  async function period(t: Tenant): Promise<string> {
    const [p] = await h.sql<{ id: string }>(
      `INSERT INTO vat_return_periods (company_id, period_start, period_end, due_date)
       VALUES ($1, '2026-07-01', '2026-09-30', '2026-10-28') RETURNING id`,
      [t.company.id]
    );
    return p.id;
  }
  const body = (t: Tenant, periodId: string) => ({
    companyId: t.company.id,
    periodId,
    box: "box1aAbuDhabiVat",
    amount: 100,
    reason: "T-134 adjustment",
  });

  it("[T-134] employee and bookkeeper get 403 and nothing is stored", async () => {
    const t = await h.createTenant({ name: "ApAdjDeny" });
    const periodId = await period(t);
    for (const role of WEAK_ROLES) {
      const m = await addMember(t, role, `ApAdj${role}`);
      deniedCentral(await m.as.post("/api/vat/autopilot/adjustments", body(t, periodId)));
    }
    const [row] = await h.sql<{ adjustments: unknown }>(
      `SELECT adjustments FROM vat_return_periods WHERE id = $1`,
      [periodId]
    );
    expect(JSON.stringify(row.adjustments ?? [])).not.toContain("T-134 adjustment");
  });

  it("[T-134] accountant and owner add an adjustment", async () => {
    const t = await h.createTenant({ name: "ApAdjOk" });
    const periodId = await period(t);
    const accountant = await addMember(t, "accountant", "ApAdjAcct");
    for (const actor of [accountant, t]) {
      const r = await actor.as.post("/api/vat/autopilot/adjustments", body(t, periodId));
      expect(r.status, r.text).toBe(201);
    }
  });
});

describe("T-134(3) tax return archive", () => {
  const entry = {
    returnType: "vat",
    periodLabel: "Q3 2026",
    periodStart: "2026-07-01",
    periodEnd: "2026-09-30",
    filingDate: "2026-10-20",
    taxAmount: 500,
    paymentStatus: "paid",
  };

  it("[T-134] employee and bookkeeper cannot create, edit or delete archive entries", async () => {
    const t = await h.createTenant({ name: "ArchDeny" });
    const created = await t.as.post(`/api/companies/${t.company.id}/tax-returns-archive`, entry);
    expect(created.status, created.text).toBe(201);
    for (const role of WEAK_ROLES) {
      const m = await addMember(t, role, `Arch${role}`);
      deniedCentral(await m.as.post(`/api/companies/${t.company.id}/tax-returns-archive`, entry));
      deniedCentral(
        await m.as.put(`/api/tax-returns-archive/${created.body.id}`, { notes: "tamper" })
      );
      deniedCentral(await m.as.delete(`/api/tax-returns-archive/${created.body.id}`));
    }
    const rows = await h.sql<{ notes: string | null }>(
      `SELECT notes FROM tax_return_archive WHERE company_id = $1`,
      [t.company.id]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0].notes).not.toBe("tamper");
  });

  it("[T-134] accountant and owner create, edit and delete", async () => {
    const t = await h.createTenant({ name: "ArchOk" });
    const accountant = await addMember(t, "accountant", "ArchAcct");
    for (const actor of [accountant, t]) {
      const c = await actor.as.post(`/api/companies/${t.company.id}/tax-returns-archive`, entry);
      expect(c.status, c.text).toBe(201);
      const u = await actor.as.put(`/api/tax-returns-archive/${c.body.id}`, { notes: "ok" });
      expect(u.status, u.text).toBe(200);
      const d = await actor.as.delete(`/api/tax-returns-archive/${c.body.id}`);
      expect(d.status, d.text).toBe(200);
    }
  });

  it("[T-134] a stranger gets 404 on a foreign archive row, same as a missing one", async () => {
    const t = await h.createTenant({ name: "ArchOwnerB" });
    const c = await t.as.post(`/api/companies/${t.company.id}/tax-returns-archive`, entry);
    const outsider = await h.createSecondTenant({ name: "ArchOutsider" });
    const foreign = await outsider.as.delete(`/api/tax-returns-archive/${c.body.id}`);
    const missing = await outsider.as.delete(
      `/api/tax-returns-archive/00000000-0000-4000-8000-000000000000`
    );
    expect(foreign.status, foreign.text).toBe(404);
    expect(missing.status).toBe(404);
  });
});

describe("T-134(4) generating a VAT return needs tax.submit", () => {
  async function prepared(t: Tenant): Promise<string> {
    const wp = await t.as.post(`/api/companies/${t.company.id}/vat-workpapers`, {
      periodStart: "2026-07-01",
      periodEnd: "2026-09-30",
    });
    expect(wp.status, wp.text).toBe(201);
    await h.sql(`UPDATE vat_workpapers SET status = 'prepared' WHERE id = $1`, [wp.body.id]);
    return wp.body.id;
  }
  const period = { periodStart: "2026-07-01", periodEnd: "2026-09-30" };

  it("[T-134] employee and bookkeeper get 403 on generate-return and vat-returns/generate", async () => {
    const t = await h.createTenant({ name: "GenDeny" });
    const id = await prepared(t);
    for (const role of WEAK_ROLES) {
      const m = await addMember(t, role, `Gen${role}`);
      deniedCentral(
        await m.as.post(`/api/companies/${t.company.id}/vat-workpapers/${id}/generate-return`, {})
      );
      deniedCentral(await m.as.post(`/api/companies/${t.company.id}/vat-returns/generate`, period));
    }
    const rows = await h.sql(`SELECT 1 FROM vat_returns WHERE company_id = $1`, [t.company.id]);
    expect(rows).toHaveLength(0);
  });

  it("[T-134] accountant passes the permission guard on both generate routes", async () => {
    const t = await h.createTenant({ name: "GenOk" });
    const id = await prepared(t);
    const accountant = await addMember(t, "accountant", "GenAcct");
    const a = await accountant.as.post(
      `/api/companies/${t.company.id}/vat-workpapers/${id}/generate-return`,
      {}
    );
    expect(a.status, a.text).not.toBe(403);
    const b = await accountant.as.post(
      `/api/companies/${t.company.id}/vat-returns/generate`,
      period
    );
    expect(b.status, b.text).not.toBe(403);
  });
});
