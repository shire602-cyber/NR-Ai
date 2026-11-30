/**
 * A1: the E-invoicing package is e-invoicing only, so it is default-deny on the server for reads
 * and writes, for a company named in the path AND for routes that name no company (fail closed
 * for a caller whose every company is on the package).
 *
 *  - the sweep walks EVERY route the real app registers (not only /api/companies/...) and asserts
 *    allowed or refused per the allow-list, with real seeded ids where a row is involved;
 *  - an INDEPENDENT hand-written list of sensitive routes must be refused (asserted without the
 *    allow-list functions, so a mistake in the list cannot hide in both places);
 *  - the invoice flow's own calls work for a package company (2xx);
 *  - a lapsed package keeps its gating; other plans are unaffected.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { EINVOICE_PACKAGE_NON_TENANT_SEGMENTS } from "../../shared/plan-gates";

const h = useHarness();
beforeEach(() => vi.stubEnv("BILLING_ENFORCEMENT", "true"));
afterEach(() => vi.unstubAllEnvs());

// Imported inside the tests: a top-level import would open the DB pool before the harness sets it up.
const gate = () => import("../../server/middleware/featureGate");
const ZERO = "00000000-0000-4000-8000-000000000000";

const isPackageRefusal = (r: { status: number; body: any }) =>
  r.status === 403 &&
  r.body?.code === "TIER_LOCKED" &&
  r.body?.currentTier === "einvoice" &&
  /not part of your E-invoicing package/.test(r.body?.message ?? "");

type Call = (url: string, body?: unknown) => Promise<{ status: number; body: any; text: string }>;
const caller = (t: Tenant, method: string): Call =>
  method === "GET" ? (url) => t.as.get(url) : ((t.as as any)[method.toLowerCase()] as Call);

/** Seed the rows the sensitive routes address (a journal template and a company group). */
async function seed(t: Tenant) {
  const [tpl] = await h.sql<{ id: string }>(
    `INSERT INTO journal_templates (company_id, name, lines, created_by)
     VALUES ($1, 'Seed template', '[]'::jsonb, $2) RETURNING id`,
    [t.company.id, t.user.id]
  );
  const [grp] = await h.sql<{ id: string }>(
    `INSERT INTO company_groups (name, parent_company_id, created_by)
     VALUES ('Seed group', $1, $2) RETURNING id`,
    [t.company.id, t.user.id]
  );
  return { templateId: tpl.id, groupId: grp.id };
}

describe("A1 E-invoicing package is default-deny", () => {
  it("every registered route is allowed or refused exactly per the allow-list", async () => {
    const { einvoicePackageAllows } = await gate();
    const t = await h.createTenant({ planId: "einvoice" });
    const { templateId, groupId } = await seed(t);
    const routes = h.routes().filter((r) => r.path.startsWith("/api/"));
    expect(routes.length).toBeGreaterThan(500);
    const wrong: string[] = [];
    let probed = 0;
    for (const r of routes) {
      const segs = r.path.split("/").filter(Boolean).slice(1);
      // Company-less routes with their own callers (sign-in, webhooks, public pages, the company list ...).
      if (
        EINVOICE_PACKAGE_NON_TENANT_SEGMENTS.includes(segs[0] ?? "") &&
        !(segs[0] === "companies" && segs[1])
      ) {
        continue;
      }
      let url = r.path
        .replace(/:companyId/g, t.company.id)
        .replace(/^\/api\/companies\/:[A-Za-z]+/, `/api/companies/${t.company.id}`)
        .replace(/^\/api\/journal-templates\/:[A-Za-z]+/, `/api/journal-templates/${templateId}`)
        .replace(/^\/api\/company-groups\/:[A-Za-z]+/, `/api/company-groups/${groupId}`)
        .replace(/:[A-Za-z]+\??/g, ZERO);
      // A company named in the query or body for routes that carry it there.
      url += url.includes("?") ? "" : `?companyId=${t.company.id}`;
      const expectDenied = !einvoicePackageAllows(url.split("?")[0], r.method);
      const res = await caller(t, r.method)(url, { companyId: t.company.id });
      probed += 1;
      // A row-id route probed with an id that does not exist is answered 404/400 by the role
      // policy before the plan gate; the sensitive routes with real ids are in the next test.
      const unknownRow = url.includes(ZERO) && [400, 404].includes(res.status);
      const refusedOrUnreachable = isPackageRefusal(res) || unknownRow;
      if (expectDenied ? !refusedOrUnreachable : isPackageRefusal(res)) {
        wrong.push(
          `${r.method} ${r.path} -> ${res.status} (expected ${expectDenied ? "refused" : "allowed"})`
        );
      }
    }
    expect(probed).toBeGreaterThan(400);
    expect(wrong).toEqual([]);
  }, 900_000);

  it("independent list: sensitive accounting routes are refused (no allow-list code involved)", async () => {
    const t = await h.createTenant({ planId: "einvoice" });
    const { templateId, groupId } = await seed(t);
    const c = `/api/companies/${t.company.id}`;
    const sensitive: Array<[string, string]> = [
      ["GET", `${c}/financial-statements/profit-loss`],
      ["GET", `${c}/financial-statements/balance-sheet`],
      ["GET", `${c}/reports/trial-balance`],
      ["GET", `${c}/reports/general-ledger`],
      ["GET", `${c}/reports/ar-aging`],
      ["GET", `${c}/reports/ap-aging`],
      ["GET", `${c}/vat-returns`],
      ["GET", `${c}/vat/201`],
      ["POST", `${c}/vat-returns`],
      ["GET", `${c}/receivables`],
      ["GET", `${c}/vendors/aging`],
      ["GET", `${c}/vendors/${ZERO}/statement`],
      ["GET", `${c}/customer-statements`],
      ["GET", `${c}/supplier-statements`],
      ["GET", `${c}/journal`],
      ["POST", `${c}/journal`],
      ["POST", `/api/journal-templates/${templateId}/run`],
      ["PUT", `/api/journal-templates/${templateId}`],
      ["DELETE", `/api/journal-templates/${templateId}`],
      ["POST", `${c}/exchange-rates/revalue`],
      ["GET", `${c}/exchange-rates/revalue/preview`],
      ["GET", `/api/company-groups/${groupId}/consolidated-statements`],
      ["GET", `/api/company-groups/${groupId}/consolidated-statements/export`],
      ["POST", `/api/company-groups/${groupId}/consolidation-runs`],
      ["POST", `/api/company-groups/${groupId}/eliminations`],
      ["GET", `${c}/cashflow/forecast`],
      ["GET", `${c}/backups`],
      ["POST", `${c}/backups`],
      ["GET", `${c}/bills`],
      ["POST", `${c}/bank-accounts`],
      ["POST", `${c}/imports`],
      ["GET", `${c}/invoices/${ZERO}/payments`],
      ["POST", `${c}/invoices/${ZERO}/payments`],
      ["GET", `/api/dashboard?companyId=${t.company.id}`],
      ["GET", `/api/analytics/my-dashboard`],
      ["POST", `/api/ai/chat`],
      ["GET", `/api/company-groups`],
    ];
    const open: string[] = [];
    for (const [method, url] of sensitive) {
      const res = await caller(t, method)(url, {});
      if (!isPackageRefusal(res))
        open.push(`${method} ${url} -> ${res.status} ${res.text.slice(0, 100)}`);
    }
    expect(open).toEqual([]);
  }, 300_000);

  it("the invoice flow's own calls work for a package company (2xx)", async () => {
    const t = await h.createTenant({ planId: "einvoice" });
    const c = `/api/companies/${t.company.id}`;
    const ok = async (label: string, p: Promise<{ status: number; text: string }>) => {
      const r = await p;
      expect(r.status, `${label}: ${r.text.slice(0, 200)}`).toBeLessThan(300);
      return r as any;
    };
    await ok("companies", t.as.get(`/api/companies`));
    await ok("accounts", t.as.get(`${c}/accounts`));
    await ok("customers", t.as.get(`${c}/customer-contacts`));
    await ok("tax-rates", t.as.get(`${c}/tax-rates`));
    await ok("numbering", t.as.get(`${c}/numbering`));
    await ok("templates", t.as.get(`${c}/invoice-templates`));
    await ok("rates", t.as.get(`${c}/exchange-rates`));
    await ok("create customer", t.as.post(`${c}/customer-contacts`, { name: "Flow Buyer" }));
    const inv = await ok(
      "create invoice",
      t.as.post(`${c}/invoices`, {
        customerName: "Flow Buyer",
        date: new Date().toISOString().slice(0, 10),
        lines: [{ description: "Service", quantity: 1, unitPrice: 100, vatRate: 5 }],
      })
    );
    await ok("list invoices", t.as.get(`${c}/invoices`));
    await ok("open invoice", t.as.get(`/api/invoices/${inv.body.id}`));
    await ok("readiness", t.as.get(`${c}/einvoicing/readiness`));
    await ok("tax-ready", t.as.get(`${c}/einvoicing/tax-ready`));
    await ok("subscription", t.as.get(`${c}/billing/subscription`));
    for (const [label, call] of [
      ["generate", t.as.post(`/api/invoices/${inv.body.id}/generate-einvoice`, {})],
      ["validate", t.as.get(`/api/invoices/${inv.body.id}/einvoice/validate`)],
      ["status", t.as.get(`/api/invoices/${inv.body.id}/einvoice/status`)],
    ] as const) {
      const r = await call;
      expect(isPackageRefusal(r), label).toBe(false);
      expect([402, 403], `${label} ${r.text}`).not.toContain(r.status);
    }
  }, 300_000);

  it("a lapsed package keeps its gating; other plans are unaffected", async () => {
    const t = await h.createTenant({ planId: "einvoice" });
    const c = `/api/companies/${t.company.id}`;
    const { anchorEInvoiceSubscription } =
      await import("../../server/services/billing/einvoice-allowance");
    await anchorEInvoiceSubscription(t.company.id);
    // The package is cancelled: the stored plan falls back to the no-plan marker.
    await h.sql(
      `UPDATE subscriptions SET plan_id = 'free', plan_name = 'Free' WHERE company_id = $1`,
      [t.company.id]
    );
    const lapsed = await t.as.get(`${c}/financial-statements/profit-loss`);
    expect(isPackageRefusal(lapsed), lapsed.text).toBe(true);
    const lapsedGroups = await t.as.get(`/api/company-groups`);
    expect(isPackageRefusal(lapsedGroups), lapsedGroups.text).toBe(true);

    const starter = await h.createTenant({ planId: "starter" });
    const r = await starter.as.get(
      `/api/companies/${starter.company.id}/financial-statements/profit-loss`
    );
    expect(isPackageRefusal(r)).toBe(false);
    const g = await starter.as.get(`/api/company-groups`);
    expect(isPackageRefusal(g)).toBe(false);
  }, 300_000);

  it("a foreign-currency invoice is not refused for the package (foreign e-invoices are in scope)", async () => {
    const t = await h.createTenant({ planId: "einvoice" });
    const r = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
      customerName: "Foreign Buyer",
      date: new Date().toISOString().slice(0, 10),
      currency: "USD",
      lines: [{ description: "Service", quantity: 1, unitPrice: 100, vatRate: 5 }],
    });
    expect(r.body?.code, r.text).not.toBe("TIER_LOCKED");
    expect(isPackageRefusal(r)).toBe(false);
  });
});
