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
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride({
    name: "test",
    send: async () => ({ providerMessageId: "t355" }),
  });
});

afterEach(async () => {
  delete process.env.RESEND_API_KEY;
  delete process.env.EMAIL_VERIFICATION_GRACE_DAYS;
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride(null);
});

interface Fixture {
  t: Tenant;
  calls: Record<string, () => Promise<{ status: number; body: any; text: string }>>;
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

  return {
    t,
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
    const { t, calls } = await fixture();
    for (const [name, call] of Object.entries(calls)) {
      const r = await call();
      expect(r.status, `${name}: ${r.text}`).toBe(403);
      expect(r.body.code, name).toBe("EMAIL_VERIFICATION_REQUIRED");
    }
    expect(await queued(t)).toEqual([]);
  });

  it("once the email is verified the same routes pass the gate", async () => {
    const { t, calls } = await fixture();
    await h.sql(`UPDATE users SET email_verified = true, email_verified_at = now() WHERE id = $1`, [
      t.user.id,
    ]);
    for (const [name, call] of Object.entries(calls)) {
      const r = await call();
      expect(r.body?.code, `${name}: ${r.text}`).not.toBe("EMAIL_VERIFICATION_REQUIRED");
      expect(r.status, `${name}: ${r.text}`).toBeLessThan(300);
    }
    const rows = await queued(t);
    expect(rows.length).toBeGreaterThanOrEqual(CATEGORIES.length);
  });
});
