/**
 * A1 review 2 of the E-invoicing package gate:
 *  1. path matching is case-insensitive like Express routing (".../Payments", "/Write-off" ...);
 *  2. the "/api" prefix is matched case-insensitively ("/Api/...", "/API/...") for the package gate
 *     AND for the plan feature write gates;
 *  3. "lapsed package" = the last paid plan was the package (an explicit marker), not "ever had an
 *     anchor": package -> Starter -> cancel is the ordinary read-only no-plan state;
 *  4. the aggregate due-dates list leaves package companies out;
 *  5. the reconcile audit row commits with the reconciliation;
 *  6. a reconciled document counts in the subscription year it arrived.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import {
  EINVOICE_PACKAGE_DENIED_PATHS,
  EINVOICE_PACKAGE_DENIED_SEGMENTS,
} from "../../shared/plan-gates";

const h = useHarness();
beforeEach(() => vi.stubEnv("BILLING_ENFORCEMENT", "true"));
afterEach(() => vi.unstubAllEnvs());

// Imported inside the tests: a top-level import would open the DB pool before the harness is up.
const gate = () => import("../../server/middleware/featureGate");
const allowance = () => import("../../server/services/billing/einvoice-allowance");
const ZERO = "00000000-0000-4000-8000-000000000000";

const isPackageRefusal = (r: { status: number; body: any }) =>
  r.status === 403 && r.body?.code === "TIER_LOCKED" && r.body?.currentTier === "einvoice";

type Call = (url: string, body?: unknown) => Promise<{ status: number; body: any; text: string }>;
const caller = (t: Tenant, method: string): Call =>
  method === "GET" ? (url) => t.as.get(url) : ((t.as as any)[method.toLowerCase()] as Call);

/** "companies/x/invoices/y/payments" -> "Companies/X/Invoices/Y/Payments" (every segment). */
const capitalise = (path: string) =>
  path.replace(/(^|\/)([a-z])/g, (_m, sep: string, ch: string) => `${sep}${ch.toUpperCase()}`);

/** A concrete path for a deny pattern (ids replaced by a zero uuid). */
const concrete = (pattern: string) =>
  pattern
    .replace(/\/\*\*$/, "/x")
    .split("/")
    .map((s) => (s === "*" ? ZERO : s))
    .join("/");

/** Put `user` into `other`'s company too (a user with a package and a normal company). */
async function joinCompany(user: Tenant, other: Tenant) {
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'owner')`, [
    other.company.id,
    user.user.id,
  ]);
}

describe("A1 package gate ignores letter case", () => {
  it("every denied pattern and segment word stays denied when capitalised or under /Api", async () => {
    const { einvoicePackageAllows } = await gate();
    const methods = ["GET", "POST", "PUT", "PATCH", "DELETE"];
    const wrong: string[] = [];
    for (const pattern of EINVOICE_PACKAGE_DENIED_PATHS) {
      const rel = concrete(pattern);
      for (const variant of [
        `/api/${rel}`,
        `/api/${capitalise(rel)}`,
        `/Api/${rel}`,
        `/API/${capitalise(rel)}`,
      ]) {
        for (const m of methods) {
          if (einvoicePackageAllows(variant, m)) wrong.push(`${m} ${variant}`);
        }
      }
    }
    for (const word of EINVOICE_PACKAGE_DENIED_SEGMENTS) {
      for (const variant of [
        `/api/companies/${ZERO}/invoices/${word.toUpperCase()}`,
        `/Api/companies/${ZERO}/customers/${capitalise(word)}`,
      ]) {
        for (const m of methods) {
          if (einvoicePackageAllows(variant, m)) wrong.push(`${m} ${variant}`);
        }
      }
    }
    expect(wrong).toEqual([]);
  });

  it("the named denied routes are refused over HTTP with capitalised segments and /Api prefix", async () => {
    const t = await h.createTenant({ planId: "einvoice" });
    const c = `/api/companies/${t.company.id}`;
    const routes: Array<[string, string]> = [
      ["POST", `${c}/invoices/${ZERO}/Payments`],
      ["POST", `${c}/invoices/${ZERO}/Write-off`],
      ["POST", `${c}/invoices/${ZERO}/Payment-links`],
      ["POST", `${c}/invoices/${ZERO}/Send-reminder`],
      ["POST", `${c}/customer-contacts/${ZERO}/Portal-access`],
      ["POST", `${c}/customer-contacts/${ZERO}/Portal-invitations`],
      ["POST", `${c}/vendors/Backfill`],
      ["POST", `${c}/onboarding/Coa-template`],
      ["GET", `${c}/Financial-Statements/Profit-Loss`],
      ["GET", `${c}/REPORTS/trial-balance`],
      ["GET", `${c}/Vendors/Aging`],
      ["POST", `${c}/Exchange-Rates/Revalue`],
      ["GET", `${c.replace("/api/", "/Api/")}/invoices/${ZERO}/payments`],
      ["POST", `${c.replace("/api/", "/API/")}/invoices/${ZERO}/payments`],
    ];
    const open: string[] = [];
    for (const [method, url] of routes) {
      const res = await caller(t, method)(url, {});
      if (!isPackageRefusal(res)) {
        open.push(`${method} ${url} -> ${res.status} ${res.text.slice(0, 80)}`);
      }
    }
    expect(open).toEqual([]);
  }, 300_000);

  it("a user with a package company and a normal company: /Api and /API prefixes refuse the package company's reports", async () => {
    const pkg = await h.createTenant({ planId: "einvoice" });
    const normal = await h.createTenant({ planId: "starter" });
    await joinCompany(pkg, normal);
    const rel = `companies/${pkg.company.id}/financial-statements/profit-loss`;
    for (const prefix of ["/api/", "/Api/", "/API/"]) {
      const r = await pkg.as.get(`${prefix}${rel}`);
      expect(isPackageRefusal(r), `${prefix}: ${r.status} ${r.text.slice(0, 120)}`).toBe(true);
    }
    // The user's normal company is still served.
    const ok = await pkg.as.get(
      `/Api/companies/${normal.company.id}/financial-statements/profit-loss`
    );
    expect(isPackageRefusal(ok), ok.text).toBe(false);
  }, 300_000);

  it("a Starter plan write gate still applies under /Api and with capitalised segments", async () => {
    const t = await h.createTenant({ planId: "starter" });
    const id = t.company.id;
    for (const url of [
      `/api/companies/${id}/fixed-assets`,
      `/Api/companies/${id}/fixed-assets`,
      `/API/Companies/${id}/Fixed-Assets`,
    ]) {
      const r = await t.as.post(url, {});
      expect(r.status, `${url}: ${r.text.slice(0, 120)}`).toBe(403);
      expect(r.body?.code, url).toBe("TIER_LOCKED");
    }
  }, 300_000);
});

describe("A1 lapsed package is 'the last paid plan was the package'", () => {
  const setPlan = (admin: Tenant, companyId: string, planId: string) =>
    admin.as.put(`/api/admin/companies/${companyId}/plan`, { planId });

  it("package -> Starter -> cancel is NOT package-gated; package -> cancel IS", async () => {
    const admin = await h.createTenant({ isAdmin: true });
    const viaStarter = await h.createTenant();
    const direct = await h.createTenant();
    const report = (t: Tenant) =>
      t.as.get(
        `/api/companies/${t.company.id}/financial-statements/profit-loss?from=2026-01-01&to=2026-12-31`
      );

    for (const t of [viaStarter, direct]) {
      const r = await setPlan(admin, t.company.id, "einvoice");
      expect(r.status, r.text).toBe(200);
      expect(isPackageRefusal(await report(t))).toBe(true);
    }
    // package -> Starter
    expect((await setPlan(admin, viaStarter.company.id, "starter")).status).toBe(200);
    expect(isPackageRefusal(await report(viaStarter))).toBe(false);
    // ... -> cancelled (no plan): the ordinary read-only state, accounting reads still work
    expect((await setPlan(admin, viaStarter.company.id, "none")).status).toBe(200);
    const readable = await report(viaStarter);
    expect(isPackageRefusal(readable), readable.text).toBe(false);
    expect(readable.status, readable.text).toBeLessThan(400);

    // package -> cancelled: still package-gated
    expect((await setPlan(admin, direct.company.id, "none")).status).toBe(200);
    expect(isPackageRefusal(await report(direct))).toBe(true);
    // ... and a tier plan afterwards lifts it
    expect((await setPlan(admin, direct.company.id, "starter")).status).toBe(200);
    expect(isPackageRefusal(await report(direct))).toBe(false);
  }, 300_000);

  it("the no-company fail-closed rule follows the same marker", async () => {
    const admin = await h.createTenant({ isAdmin: true });
    const t = await h.createTenant();
    await setPlan(admin, t.company.id, "einvoice");
    await setPlan(admin, t.company.id, "starter");
    await setPlan(admin, t.company.id, "none");
    const r = await t.as.get(`/api/company-groups`);
    expect(isPackageRefusal(r), r.text).toBe(false);
  }, 300_000);
});

describe("A1 aggregate due dates leave package companies out", () => {
  it("GET /api/vat/autopilot/due-dates lists only the caller's non-package companies", async () => {
    const pkg = await h.createTenant({ planId: "einvoice" });
    const normal = await h.createTenant({ planId: "starter" });
    await joinCompany(pkg, normal);
    const lapsed = await h.createTenant();
    await joinCompany(pkg, lapsed);
    const { anchorEInvoiceSubscription } = await allowance();
    await anchorEInvoiceSubscription(lapsed.company.id);
    await h.sql(
      `UPDATE subscriptions SET plan_id = 'free', plan_name = 'Free' WHERE company_id = $1`,
      [lapsed.company.id]
    );
    const r = await pkg.as.get(`/api/vat/autopilot/due-dates`);
    expect(r.status, r.text).toBe(200);
    const ids = new Set((r.body as Array<{ companyId: string }>).map((d) => d.companyId));
    expect(ids.has(normal.company.id)).toBe(true);
    expect(ids.has(pkg.company.id)).toBe(false);
    expect(ids.has(lapsed.company.id)).toBe(false);
  }, 300_000);
});

describe("A1 reconcile of unmetered inbound documents", () => {
  async function seedUnmetered(t: Tenant, anchorDaysAgo: number, receivedDaysAgo: number) {
    const day = (n: number) => new Date(Date.now() - n * 86400_000);
    await h.sql(
      `INSERT INTO usage_counters (company_id, period, metric, count)
            VALUES ($1, 'einv-anchor', $2, 1)`,
      [t.company.id, day(anchorDaysAgo).toISOString().slice(0, 10)]
    );
    const [doc] = await h.sql<{ id: string }>(
      `INSERT INTO einvoice_inbound_documents (company_id, document_number, sha256, received_at)
            VALUES ($1, 'REC-1', 'abc', $2) RETURNING id`,
      [t.company.id, day(receivedDaysAgo).toISOString()]
    );
    await h.sql(
      `INSERT INTO usage_counters (company_id, period, metric, count)
            VALUES ($1, 'einv-doc', $2, 1)`,
      [t.company.id, `unmetered:${doc.id}`]
    );
    return doc.id;
  }

  it("counts the document in the subscription year it arrived, not the year of the reconcile", async () => {
    const t = await h.createTenant({ planId: "einvoice" });
    // Anchor 800 days ago (now = year 2); the document arrived 400 days ago (year 1).
    await seedUnmetered(t, 800, 400);
    const { reconcileUnmetered } = await allowance();
    expect(await reconcileUnmetered(t.company.id)).toEqual({ reconciled: 1, remaining: 0 });
    const rows = await h.sql<{ period: string; count: number }>(
      `SELECT period, count FROM usage_counters
        WHERE company_id = $1 AND metric = 'documents' ORDER BY period`,
      [t.company.id]
    );
    expect(rows.map((r) => [r.period, Number(r.count)])).toEqual([["einv-y1", 1]]);
  }, 300_000);

  it("writes the audit row in the reconcile transaction (an audit failure rolls the count back)", async () => {
    const admin = await h.createTenant({ isAdmin: true });
    const t = await h.createTenant({ planId: "einvoice" });
    const id = await seedUnmetered(t, 10, 5);
    const { reconcileUnmetered } = await allowance();
    // A user id that does not exist makes the audit insert fail: nothing may be left half done.
    await expect(
      reconcileUnmetered(t.company.id, new Date(), { userId: ZERO })
    ).rejects.toBeTruthy();
    expect(
      await h.sql(`SELECT 1 FROM usage_counters WHERE company_id = $1 AND metric = $2`, [
        t.company.id,
        `unmetered:${id}`,
      ])
    ).toHaveLength(1);
    expect(
      await h.sql(`SELECT 1 FROM usage_counters WHERE company_id = $1 AND metric = 'documents'`, [
        t.company.id,
      ])
    ).toHaveLength(0);

    // Through the route: counted and audited together.
    const r = await admin.as.post(
      `/api/admin/companies/${t.company.id}/einvoice-cap/reconcile`,
      {}
    );
    expect(r.status, r.text).toBe(200);
    expect(r.body).toMatchObject({ reconciled: 1, remaining: 0 });
    const audit = await h.sql(
      `SELECT 1 FROM audit_logs WHERE company_id = $1 AND action = 'billing.einvoice_reconcile'
          AND user_id = $2`,
      [t.company.id, admin.user.id]
    );
    expect(audit).toHaveLength(1);
  }, 300_000);
});
