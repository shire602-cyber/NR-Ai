/**
 * A1: the E-invoicing package is e-invoicing only, so it is default-deny on the server for reads
 * and writes. This sweep enumerates every route the real app registers under a company and
 * asserts each is allowed or refused for a company on the package exactly per the allow-list
 * (shared/plan-gates.ts EINVOICE_PACKAGE_ALLOWED_PATHS), then pins the headline refusals
 * (statements, trial balance, VAT returns, ageing, ledger, reports) and the foreign-currency rule.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHarness } from "./harness";
import { EINVOICE_PACKAGE_ALLOWED_PATHS } from "../../shared/plan-gates";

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

describe("A1 E-invoicing package is default-deny", () => {
  it("every company route is allowed or refused exactly per the allow-list (reads and writes)", async () => {
    const { einvoicePackageAllows } = await gate();
    const t = await h.createTenant({ planId: "einvoice" });
    const routes = h
      .routes()
      .filter((r) => /^\/api\/companies\/:[A-Za-z]+(\/|$)/.test(r.path))
      .filter((r) => !/\/(logo|backups)/.test(r.path) || true);
    expect(routes.length).toBeGreaterThan(200);
    const wrong: string[] = [];
    for (const r of routes) {
      const url = r.path
        .replace(/^\/api\/companies\/:[A-Za-z]+/, `/api/companies/${t.company.id}`)
        .replace(/:[A-Za-z]+\??/g, ZERO);
      const expectDenied = !einvoicePackageAllows(url);
      const res =
        r.method === "GET"
          ? await t.as.get(url)
          : await (t.as as any)[r.method.toLowerCase()](url, {});
      if (isPackageRefusal(res) !== expectDenied) {
        wrong.push(
          `${r.method} ${r.path} -> ${res.status} (expected ${expectDenied ? "refused" : "allowed"})`
        );
      }
    }
    expect(wrong).toEqual([]);
  }, 600_000);

  it("the allow-list is e-invoicing, customers, suppliers, items, sales documents and account basics", async () => {
    const { einvoicePackageAllows } = await gate();
    const allowed = (p: string) => einvoicePackageAllows(p);
    for (const p of [
      "/api/companies/c1/einvoicing/readiness",
      "/api/companies/c1/einvoice/partner",
      "/api/companies/c1/invoices",
      "/api/companies/c1/customer-contacts/x",
      "/api/companies/c1/vendors",
      "/api/companies/c1/products",
      "/api/companies/c1/credit-notes",
      "/api/companies/c1/debit-notes",
      "/api/companies/c1/billing/subscription",
      "/api/companies/c1/team/invitations",
      "/api/companies/c1",
      "/api/invoices/x/einvoice/submit",
    ]) {
      expect(allowed(p), p).toBe(true);
    }
    for (const p of [
      "/api/companies/c1/financial-statements/profit-loss",
      "/api/companies/c1/reports/trial-balance",
      "/api/companies/c1/vat-returns",
      "/api/companies/c1/vat/adjustments",
      "/api/companies/c1/receivables",
      "/api/companies/c1/journal",
      "/api/companies/c1/bills",
      "/api/companies/c1/backups",
      "/api/companies/c1/numbering",
      "/api/companies/c1/company-groups",
      "/api/companies/c1/cashflow/forecast",
      "/api/companies/c1/report-delivery/subscriptions",
      "/api/companies/c1/anomalies",
      "/api/companies/c1/imports",
      "/api/bills/x",
    ]) {
      expect(allowed(p), p).toBe(false);
    }
    expect(EINVOICE_PACKAGE_ALLOWED_PATHS.length).toBeGreaterThan(10);
  });

  it("statements, trial balance, VAT returns, ageing, ledger and reports are refused with 403 TIER_LOCKED", async () => {
    const t = await h.createTenant({ planId: "einvoice" });
    const base = `/api/companies/${t.company.id}`;
    for (const path of [
      "financial-statements/profit-loss",
      "reports/trial-balance",
      "vat-returns",
      "receivables",
      "journal",
      "reports/general-ledger",
    ]) {
      const r = await t.as.get(`${base}/${path}`);
      expect(isPackageRefusal(r), `${path} ${r.status} ${r.text}`).toBe(true);
    }
  });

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
