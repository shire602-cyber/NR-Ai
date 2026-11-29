/**
 * A1: the annual E-invoicing package (plan id "einvoice").
 *
 * What the customer is told: unlimited e-invoices, no figure anywhere. What the server keeps: a
 * hidden internal cap (server/services/billing/einvoice-allowance.ts, 2,000 documents per
 * subscription year, unused documents carry over). This file pins the internal behaviour:
 *
 *   - gating: e-invoicing, customers, suppliers, items and sales documents work; accounting
 *     modules are refused (403 TIER_LOCKED); reads always work;
 *   - the 2,000th outbound document is allowed, the 2,001st is held with a neutral message;
 *   - a retry or resubmission of a counted document never counts twice;
 *   - an inbound document over the cap is still received and stored, marked over the cap, and the
 *     NR admins are notified; a duplicate delivery counts once;
 *   - unused documents carry over to the next subscription year;
 *   - an NR admin can raise or lift the cap with a reason (audited); a tenant cannot;
 *   - no tenant or public API shows the figure.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { PINT_AE_FIXTURES, fixtureCompany, type PintAeFixture } from "../fixtures/pint-ae/fixtures";

const h = useHarness();

beforeEach(() => vi.stubEnv("BILLING_ENFORCEMENT", "true"));
afterEach(() => vi.unstubAllEnvs());

const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const packageTenant = (opts: Parameters<typeof h.createTenant>[0] = {}) =>
  h.createTenant({ ...opts, planId: "einvoice" });

/** Put `n` documents into the current subscription year's counter (anchored today). */
async function seedUsed(
  companyId: string,
  n: number,
  anchor = new Date().toISOString().slice(0, 10)
) {
  await h.sql(
    `INSERT INTO usage_counters (company_id, period, metric, count)
          VALUES ($1, 'einv-anchor', $2, 1)
     ON CONFLICT (company_id, period, metric) DO NOTHING`,
    [companyId, anchor]
  );
  await h.sql(
    `INSERT INTO usage_counters (company_id, period, metric, count)
          VALUES ($1, 'einv-y0', 'documents', $2)
     ON CONFLICT (company_id, period, metric) DO UPDATE SET count = $2`,
    [companyId, n]
  );
}

async function claim(companyId: string, direction: "outbound" | "inbound", documentId: string) {
  const { db } = await import("../../server/db");
  const { claimEInvoiceDocument } =
    await import("../../server/services/billing/einvoice-allowance");
  return db.transaction((tx) => claimEInvoiceDocument(tx, companyId, { direction, documentId }));
}

async function used(companyId: string): Promise<number> {
  const rows = await h.sql<{ count: number }>(
    `SELECT count FROM usage_counters WHERE company_id = $1 AND period = 'einv-y0' AND metric = 'documents'`,
    [companyId]
  );
  return rows[0] ? Number(rows[0].count) : 0;
}

describe("A1 E-invoicing package: what it includes", () => {
  it("allows e-invoicing documents, customers, suppliers and items; refuses accounting modules; reads work", async () => {
    const t = await packageTenant();
    const customer = await t.as.post(`${base(t)}/customer-contacts`, { name: "Buyer LLC" });
    expect(customer.status, customer.text).toBeLessThan(300);
    const vendor = await t.as.post(`${base(t)}/vendors`, { name: "Supplier LLC" });
    expect(vendor.status, vendor.text).toBeLessThan(300);
    const item = await t.as.post(`${base(t)}/products`, { name: "Item", unitPrice: 10 });
    expect(item.status, item.text).toBeLessThan(300);
    const invoice = await t.as.post(`${base(t)}/invoices`, {
      customerName: "Buyer LLC",
      date: new Date().toISOString().slice(0, 10),
      lines: [{ description: "Service", quantity: 1, unitPrice: 100, vatRate: 5 }],
    });
    expect(invoice.status, invoice.text).toBe(200);
    const gen = await t.as.post(`/api/invoices/${invoice.body.id}/generate-einvoice`, {});
    expect([402, 403], gen.text).not.toContain(gen.status);

    for (const [path, body] of [
      [`${base(t)}/bills`, { vendorName: "X", lines: [] }],
      [`${base(t)}/journal`, { memo: "x", lines: [] }],
      [`${base(t)}/bank-accounts`, { nameEn: "Bank", bankName: "Bank" }],
      [`${base(t)}/employees`, { name: "Not included" }],
      [`${base(t)}/fixed-assets`, { name: "Not included" }],
    ] as const) {
      const r = await t.as.post(path, body);
      expect(r.status, `${path} ${r.text}`).toBe(403);
      expect(r.body.code).toBe("TIER_LOCKED");
    }
    expect((await t.as.get(`${base(t)}/invoices`)).status).toBe(200);
  });
});

describe("A1 E-invoicing package: the internal document cap", () => {
  it("the 2,000th outbound document is allowed and the 2,001st is held with a neutral message", async () => {
    const t = await packageTenant();
    await seedUsed(t.company.id, 1999);
    const last = await claim(t.company.id, "outbound", "00000000-0000-4000-8000-000000000001");
    expect(last).toMatchObject({ metered: true, counted: true });
    expect(await used(t.company.id)).toBe(2000);

    let err: unknown;
    try {
      await claim(t.company.id, "outbound", "00000000-0000-4000-8000-000000000002");
    } catch (e) {
      err = e;
    }
    expect(err).toMatchObject({ code: "EINVOICE_ON_HOLD", statusCode: 409 });
    const text = JSON.stringify({
      m: (err as Error).message,
      d: (err as { details?: unknown }).details,
    });
    expect(text).not.toMatch(/\d{3,}/);
    expect((err as Error).message).toMatch(/needs attention/i);
    expect(await used(t.company.id)).toBe(2000);
  });

  it("a retry or resubmission of a counted outbound document never counts twice, even at the cap", async () => {
    const t = await packageTenant();
    await seedUsed(t.company.id, 1999);
    const id = "00000000-0000-4000-8000-0000000000aa";
    expect((await claim(t.company.id, "outbound", id)).counted).toBe(true);
    const again = await claim(t.company.id, "outbound", id);
    expect(again).toMatchObject({ metered: true, counted: false });
    expect(await used(t.company.id)).toBe(2000);
  });

  it("is concurrency-safe: two outbound claims for the last slot give one success", async (ctx) => {
    ctx.skip(!h.concurrencySupported);
    const t = await packageTenant();
    await seedUsed(t.company.id, 1999);
    const results = await Promise.allSettled([
      claim(t.company.id, "outbound", "00000000-0000-4000-8000-0000000000b1"),
      claim(t.company.id, "outbound", "00000000-0000-4000-8000-0000000000b2"),
    ]);
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
    expect(await used(t.company.id)).toBe(2000);
  });

  it("other plans are not metered", async () => {
    const t = await h.createTenant({ planId: "enterprise" });
    expect(
      await claim(t.company.id, "outbound", "00000000-0000-4000-8000-0000000000c1")
    ).toMatchObject({
      metered: false,
    });
    expect(await used(t.company.id)).toBe(0);
  });

  it("unused documents carry over to the next subscription year", async () => {
    const t = await packageTenant();
    const { internalAllowanceStatus } =
      await import("../../server/services/billing/einvoice-allowance");
    const anchor = new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0, 10);
    await seedUsed(t.company.id, 500, anchor);
    const s = await internalAllowanceStatus(t.company.id);
    expect(s).toMatchObject({ year: 1, carriedOver: 1500, allowance: 3500, used: 0 });
    // 3,500 documents are available this year: the 3,500th is allowed and the next is held.
    await h.sql(
      `INSERT INTO usage_counters (company_id, period, metric, count) VALUES ($1, 'einv-y1', 'documents', 3499)`,
      [t.company.id]
    );
    expect(
      (await claim(t.company.id, "outbound", "00000000-0000-4000-8000-0000000000d1")).counted
    ).toBe(true);
    await expect(
      claim(t.company.id, "outbound", "00000000-0000-4000-8000-0000000000d2")
    ).rejects.toMatchObject({
      code: "EINVOICE_ON_HOLD",
    });
  });
});

describe("A1 E-invoicing package: inbound is never dropped", () => {
  async function inboundXml(buyerTrn: string, number: string) {
    const fixture = PINT_AE_FIXTURES[0] as PintAeFixture;
    const { generateEInvoiceXML } = await import("../../server/services/einvoice.service");
    return generateEInvoiceXML(
      { ...fixture.invoice, number },
      fixture.lines,
      fixtureCompany,
      { ...fixture.customer, trn: buyerTrn, endpointId: buyerTrn.slice(0, 10) },
      fixture.opts
    ).xml;
  }

  it("over the cap a document is still stored and flagged, admins are notified, a duplicate counts once", async () => {
    const buyerTrn = "100555666700003";
    const t = await packageTenant({ companyColumns: { trn_vat_number: buyerTrn } });
    const admin = await h.createTenant({ isAdmin: true });
    await seedUsed(t.company.id, 2000);
    const xml = await inboundXml(buyerTrn, "A1-IN-OVER-1");
    const { processInboundEInvoice } = await import("../../server/services/einvoice/inbound");
    const input = { company: { id: t.company.id, trnVatNumber: buyerTrn }, xml };

    await processInboundEInvoice(input).catch(() => undefined);
    const rows = await h.sql<{ id: string }>(
      `SELECT id FROM einvoice_inbound_documents WHERE company_id = $1 AND document_number = 'A1-IN-OVER-1'`,
      [t.company.id]
    );
    expect(rows).toHaveLength(1);
    expect(await used(t.company.id)).toBe(2001);
    const flagged = await h.sql(
      `SELECT 1 FROM usage_counters WHERE company_id = $1 AND period = 'einv-doc' AND metric = $2`,
      [t.company.id, `over:${rows[0].id}`]
    );
    expect(flagged).toHaveLength(1);
    const notes = await h.sql(
      `SELECT 1 FROM notifications WHERE user_id = $1 AND company_id = $2`,
      [admin.user.id, t.company.id]
    );
    expect(notes.length).toBeGreaterThan(0);

    // The same document delivered again (a duplicate): still one row, counted once, no second alert.
    await processInboundEInvoice(input).catch(() => undefined);
    expect(await used(t.company.id)).toBe(2001);
    const after = await h.sql(
      `SELECT 1 FROM notifications WHERE user_id = $1 AND company_id = $2`,
      [admin.user.id, t.company.id]
    );
    expect(after).toHaveLength(notes.length);
  });

  it("under the cap a duplicate delivery counts once", async () => {
    const buyerTrn = "100555666700003";
    const t = await packageTenant({ companyColumns: { trn_vat_number: buyerTrn } });
    const xml = await inboundXml(buyerTrn, "A1-IN-DUP-1");
    const { processInboundEInvoice } = await import("../../server/services/einvoice/inbound");
    const input = { company: { id: t.company.id, trnVatNumber: buyerTrn }, xml };
    await processInboundEInvoice(input).catch(() => undefined);
    await processInboundEInvoice(input).catch(() => undefined);
    expect(await used(t.company.id)).toBe(1);
  });
});

describe("A1 E-invoicing package: NR admin unblock and privacy of the cap", () => {
  it("only an NR admin can raise or lift the cap, with a reason, audited", async () => {
    const t = await packageTenant();
    const admin = await h.createTenant({ isAdmin: true });
    const url = `/api/admin/companies/${t.company.id}/einvoice-cap`;
    expect([401, 403]).toContain((await t.as.put(url, { perYear: 5000, reason: "please" })).status);
    expect([401, 403]).toContain((await t.as.get(url)).status);
    // A reason is mandatory; unknown fields are refused.
    expect((await admin.as.put(url, { perYear: 5000 })).status).toBe(400);
    expect(
      (await admin.as.put(url, { perYear: 5000, reason: "ok ok ok", companyId: "x" })).status
    ).toBe(400);
    expect((await admin.as.put(url, { reason: "no change given" })).status).toBe(400);

    await seedUsed(t.company.id, 2000);
    const raised = await admin.as.put(url, {
      perYear: 5000,
      reason: "Customer approved extra volume",
    });
    expect(raised.status, raised.text).toBe(200);
    expect(
      (await claim(t.company.id, "outbound", "00000000-0000-4000-8000-0000000000e1")).counted
    ).toBe(true);
    const status = await admin.as.get(url);
    expect(status.body.status).toMatchObject({ perYear: 5000, used: 2001 });

    const lifted = await admin.as.put(url, { lift: true, reason: "Refunded and unblocked" });
    expect(lifted.status, lifted.text).toBe(200);
    const audit = await h.sql<{ details: string; user_id: string }>(
      `SELECT details, user_id FROM audit_logs WHERE company_id = $1 AND action = 'billing.einvoice_cap_set' ORDER BY created_at`,
      [t.company.id]
    );
    expect(audit).toHaveLength(2);
    expect(audit[0].user_id).toBe(admin.user.id);
    expect(audit[0].details).toContain("Customer approved extra volume");
    expect(audit[1].details).toContain("Refunded and unblocked");
  });

  it("a changed cap applies from the current year only; the audit commits with it", async () => {
    const t = await packageTenant();
    const admin = await h.createTenant({ isAdmin: true });
    const { internalAllowanceStatus } =
      await import("../../server/services/billing/einvoice-allowance");
    const anchor = new Date(Date.now() - 400 * 86_400_000).toISOString().slice(0, 10);
    await seedUsed(t.company.id, 500, anchor);
    const set = await admin.as.put(`/api/admin/companies/${t.company.id}/einvoice-cap`, {
      perYear: 100,
      reason: "Reduced by agreement",
    });
    expect(set.status, set.text).toBe(200);
    // Year 0's carry-over (1,500) is untouched; only this year's own cap changed.
    expect(await internalAllowanceStatus(t.company.id)).toMatchObject({
      year: 1,
      carriedOver: 1500,
      perYear: 100,
      allowance: 1600,
    });
    const audit = await h.sql<{ details: string }>(
      `SELECT details FROM audit_logs WHERE company_id = $1 AND action = 'billing.einvoice_cap_set'`,
      [t.company.id]
    );
    expect(audit).toHaveLength(1);
    expect(audit[0].details).toContain("Reduced by agreement");
  });

  it("the limit routes refuse a company that is not on the package and create no state", async () => {
    const t = await h.createTenant({ planId: "starter" });
    const admin = await h.createTenant({ isAdmin: true });
    const r = await admin.as.put(`/api/admin/companies/${t.company.id}/einvoice-cap`, {
      perYear: 5000,
      reason: "Not a package company",
    });
    expect(r.status, r.text).toBe(409);
    const rows = await h.sql(
      `SELECT 1 FROM usage_counters WHERE company_id = $1 AND period IN ('einv-cap', 'einv-anchor')`,
      [t.company.id]
    );
    expect(rows).toHaveLength(0);
  });

  it("no tenant or public API returns the document figure", async () => {
    const t = await packageTenant();
    await seedUsed(t.company.id, 1234);
    const urls = [
      `${base(t)}/billing/usage`,
      `${base(t)}/billing/subscription`,
      `${base(t)}/einvoicing/inbound`,
      `${base(t)}/einvoicing/readiness`,
    ];
    for (const url of urls) {
      const r = await t.as.get(url);
      expect(r.text, url).not.toMatch(/2,?000\b|\b1,?234\b|einv-|documents/i);
    }
    const plans = await h.anon.get("/api/billing/plans");
    expect(plans.text).not.toMatch(/2,?000\b/);
  });
});
