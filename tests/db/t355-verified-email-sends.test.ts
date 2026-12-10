/**
 * T-355: every route that emails a caller-supplied address in the company's name needs a
 * verified account email (403 EMAIL_VERIFICATION_REQUIRED, nothing queued), not only
 * invoices/:id/send-email. Real app, real outbox.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiToday } from "../helpers/dates";

const h = useHarness();
const DATE = dubaiToday();
const base = (t: Tenant) => `/api/companies/${t.company.id}`;
const CATEGORIES = ["quote", "reminder", "purchase_order", "statement", "einvoice_approver_link"];

beforeEach(async () => {
  // Enforcement needs a provider and no grace period, so a fresh unverified user is restricted.
  process.env.RESEND_API_KEY = "re_test_t355";
  process.env.EMAIL_VERIFICATION_GRACE_DAYS = "0";
  // T-1088: the approver e-mail is queued only for a production e-invoicing connection.
  process.env.ACUBE_ENV = "production";
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride({
    name: "test",
    send: async () => ({ providerMessageId: "t355" }),
  });
});

afterEach(async () => {
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_VERIFICATION_GRACE_DAYS;
  delete process.env.ACUBE_ENV;
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride(null);
});

type Call = () => Promise<{ status: number; body: any; text: string }>;

interface Fixture {
  t: Tenant;
  /** Routes that queue one outbox row of the named category in this fixture. */
  calls: Record<string, Call>;
  /**
   * Routes that must be gated but queue nothing here (no overdue invoice, no subscription, no
   * approved payroll run). The verified path only asserts they are not EMAIL_VERIFICATION_REQUIRED.
   */
  gateOnly: Record<string, Call>;
  /** Recurring-invoice template calls; only autoSend true is gated. */
  recurring: {
    create: (autoSend: boolean) => Promise<any>;
    patch: (autoSend: boolean) => Promise<any>;
  };
}

async function fixture(): Promise<Fixture> {
  const t = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100123456700003",
      legal_name: "Pearl Trading L.L.C.",
      emirate: "dubai",
    },
  });
  const c = await t.as.post(`${base(t)}/customer-contacts`, {
    name: "Gulf Retail LLC",
    email: "ap@gulfretail.example",
    emirate: "dubai",
  });
  expect(c.status, c.text).toBeLessThan(300);
  const inv = await t.as.post(`${base(t)}/invoices`, {
    contactId: c.body.id,
    date: DATE,
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Consulting", quantity: 1, unitPrice: 1000, vatRate: 0.05 }],
  });
  expect(inv.status, inv.text).toBe(200);
  // Issue through the DB: the status route is itself verified-email gated.
  await h.sql(`UPDATE invoices SET status = 'sent' WHERE id = $1`, [inv.body.id]);
  const q = await t.as.post(`${base(t)}/quotes`, {
    contactId: c.body.id,
    customerName: "Gulf Retail LLC",
    date: DATE,
    lines: [{ description: "Fit-out", quantity: 1, unitPrice: 5000, vatRate: 0.05 }],
  });
  expect(q.status, q.text).toBeLessThan(300);
  const po = await t.as.post(`${base(t)}/purchase-orders`, {
    vendorName: "PO Supplier LLC",
    date: DATE,
    lines: [{ description: "Widget A", quantity: 10, unitPrice: 100, vatRate: 5 }],
  });
  expect([200, 201], po.text).toContain(po.status);
  const partners = (await t.as.get(`${base(t)}/einvoicing/partner`)).body.partners as Array<{
    id: string;
  }>;
  await t.as.put(`${base(t)}/einvoicing/partner`, { partner: partners[0].id });

  const ZERO = "00000000-0000-4000-8000-000000000000";
  // The policy middleware resolves the company from the row id, so this one needs a real row.
  const run = await h.sql(
    `INSERT INTO payroll_runs (company_id, period_month, period_year, status)
     VALUES ($1, 1, 2026, 'draft') RETURNING id`,
    [t.company.id]
  );
  const recurringBody = (autoSend: boolean) => ({
    contactId: c.body.id,
    frequency: "monthly",
    startDate: DATE,
    autoIssue: true,
    autoSend,
    ...(autoSend ? { sendToEmail: "rec@example.test" } : {}),
    lines: [{ description: "Retainer", quantity: 1, unitPrice: 500, vatRate: 0.05 }],
  });
  const template = await t.as.post(`${base(t)}/recurring-invoices`, recurringBody(false));
  expect(template.status, template.text).toBe(200);

  return {
    t,
    gateOnly: {
      bulk_send: () => t.as.post(`/api/chasing/bulk-send/${t.company.id}`, {}),
      report_queue: () => t.as.post(`${base(t)}/report-delivery/subscriptions/${ZERO}/queue`, {}),
      report_retry: () => t.as.post(`${base(t)}/report-delivery/runs/${ZERO}/retry`, {}),
      payslips: () => t.as.post(`/api/payroll-runs/${run[0].id}/payslips/email`, {}),
      reminders_run: () => t.as.post(`${base(t)}/reminders/run`, {}),
    },
    recurring: {
      create: (autoSend) => t.as.post(`${base(t)}/recurring-invoices`, recurringBody(autoSend)),
      patch: (autoSend) =>
        t.as.patch(`/api/recurring-invoices/${template.body.id}`, {
          autoSend,
          ...(autoSend ? { sendToEmail: "rec@example.test" } : {}),
        }),
    },
    calls: {
      quote: () => t.as.post(`/api/quotes/${q.body.id}/send-email`, { to: "q@example.test" }),
      reminder: () =>
        t.as.post(`${base(t)}/invoices/${inv.body.id}/send-reminder`, { to: "r@example.test" }),
      purchase_order: () =>
        t.as.post(`/api/purchase-orders/${po.body.id}/send`, { to: "po@example.test" }),
      statement: () =>
        t.as.post(`${base(t)}/customer-statements/${c.body.id}/email`, {
          to: "st@example.test",
          language: "en",
        }),
      einvoice_approver_link: () =>
        t.as.post(`${base(t)}/einvoicing/approver-links`, {
          approverName: "Huda",
          approverEmail: "huda@example.test",
        }),
    },
  };
}

async function queued(t: Tenant) {
  return h.sql(`SELECT category FROM email_outbox WHERE company_id = $1 AND category = ANY($2)`, [
    t.company.id,
    CATEGORIES,
  ]);
}

describe("T-355 customer-email routes require a verified email address", () => {
  it("an unverified account is refused on every route and nothing is queued", async () => {
    const { t, calls, gateOnly, recurring } = await fixture();
    for (const [name, call] of Object.entries({ ...calls, ...gateOnly })) {
      const r = await call();
      expect(r.status, `${name}: ${r.text}`).toBe(403);
      expect(r.body.code, name).toBe("EMAIL_VERIFICATION_REQUIRED");
    }
    for (const [name, r] of [
      ["recurring create", await recurring.create(true)],
      ["recurring patch", await recurring.patch(true)],
    ] as const) {
      expect(r.status, `${name}: ${r.text}`).toBe(403);
      expect(r.body.code, name).toBe("EMAIL_VERIFICATION_REQUIRED");
    }
    expect(await queued(t)).toEqual([]);
  });

  it("recurring templates without autoSend are not gated for an unverified account", async () => {
    const { recurring } = await fixture();
    const created = await recurring.create(false);
    expect(created.status, created.text).toBe(200);
    const patched = await recurring.patch(false);
    expect(patched.status, patched.text).toBe(200);
  });

  it("a restricted user cannot redirect or re-enable an existing autoSend template", async () => {
    const { t, recurring } = await fixture();
    await h.sql(`UPDATE users SET email_verified = true, email_verified_at = now() WHERE id = $1`, [
      t.user.id,
    ]);
    const created = await recurring.create(true);
    expect(created.status, created.text).toBe(200);
    const id = created.body.id as string;
    await h.sql(`UPDATE users SET email_verified = false, email_verified_at = NULL WHERE id = $1`, [
      t.user.id,
    ]);

    // No autoSend key in the body: the stored autoSend is what the scheduler acts on.
    const patched = await t.as.patch(`/api/recurring-invoices/${id}`, {
      sendToEmail: "attacker@example.test",
    });
    expect(patched.status, patched.text).toBe(403);
    expect(patched.body.code).toBe("EMAIL_VERIFICATION_REQUIRED");
    const row = await h.sql(`SELECT send_to_email FROM recurring_invoices WHERE id = $1`, [id]);
    expect(row[0].send_to_email).toBe("rec@example.test");

    // Toggle off is allowed; toggling back on is refused while unverified.
    const off = await t.as.patch(`/api/recurring-invoices/${id}/toggle`, {});
    expect(off.status, off.text).toBe(200);
    expect(off.body.isActive).toBe(false);
    const on = await t.as.patch(`/api/recurring-invoices/${id}/toggle`, {});
    expect(on.status, on.text).toBe(403);
    expect(on.body.code).toBe("EMAIL_VERIFICATION_REQUIRED");
    const after = await h.sql(`SELECT is_active FROM recurring_invoices WHERE id = $1`, [id]);
    expect(after[0].is_active).toBe(false);
  });

  it("once the email is verified the same routes pass the gate", async () => {
    const { t, calls, gateOnly, recurring } = await fixture();
    await h.sql(`UPDATE users SET email_verified = true, email_verified_at = now() WHERE id = $1`, [
      t.user.id,
    ]);
    for (const [name, call] of Object.entries(calls)) {
      const r = await call();
      expect(r.body?.code, `${name}: ${r.text}`).not.toBe("EMAIL_VERIFICATION_REQUIRED");
      expect(r.status, `${name}: ${r.text}`).toBeLessThan(300);
    }
    // Gate-only routes: assert only that the gate no longer blocks them (their outcome here
    // depends on data the fixture does not create, so they may legitimately 404/409).
    for (const [name, call] of Object.entries(gateOnly)) {
      const r = await call();
      expect(r.body?.code, `${name}: ${r.text}`).not.toBe("EMAIL_VERIFICATION_REQUIRED");
      // Not "route not found": the request reached its handler.
      expect(r.body?.code, `${name}: ${r.text}`).not.toBe("ROUTE_NOT_FOUND");
    }
    for (const r of [await recurring.create(true), await recurring.patch(true)]) {
      expect(r.status, r.text).toBe(200);
    }
    const rows = (await queued(t)) as Array<{ category: string }>;
    expect(new Set(rows.map((r) => r.category))).toEqual(new Set(CATEGORIES));
  });
});
