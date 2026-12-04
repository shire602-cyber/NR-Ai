/**
 * T-463: explicit documents.write rule for the per-invoice do-not-chase toggle, plus role tests
 * for the customer send routes.
 *  - an employee may toggle do-not-chase, send one chase and bulk-send; a viewer gets 403 on all;
 *  - another tenant's invoice id on do-not-chase is a 404 and leaves the flag alone.
 * The single send route records a payment chase and returns the rendered text (no mail is queued
 * there); bulk-send queues each reminder through the email outbox.
 */
import { afterEach, describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

afterEach(() => {
  delete process.env.RESEND_API_KEY; // bulk send queues only with a provider; never leak the key
});

async function overdueInvoice(t: Tenant, number: string) {
  const c = await h.sql<{ id: string }>(
    `INSERT INTO customer_contacts (company_id, name, email) VALUES ($1, 'Gulf Retail', $2)
     RETURNING id`,
    [t.company.id, `ap-${number.toLowerCase()}@gulfretail.example`]
  );
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO invoices
       (company_id, contact_id, number, customer_name, date, due_date, issued_at, status, total)
     VALUES ($1, $2, $3, 'Gulf Retail', now() - interval '40 days', now() - interval '20 days',
             now() - interval '40 days', 'sent', 120) RETURNING id`,
    [t.company.id, c[0].id, number]
  );
  return rows[0].id;
}

const outboxCount = async (t: Tenant) =>
  (await h.sql(`SELECT 1 FROM email_outbox WHERE company_id = $1`, [t.company.id])).length;
const chaseCount = async (t: Tenant) =>
  (await h.sql(`SELECT 1 FROM payment_chases WHERE company_id = $1`, [t.company.id])).length;
const flag = async (id: string) =>
  (
    await h.sql<{ do_not_chase: boolean }>(`SELECT do_not_chase FROM invoices WHERE id = $1`, [id])
  )[0].do_not_chase;

describe("[T-463] chasing role checks", () => {
  it("an employee may toggle do-not-chase; a viewer is refused and the flag stays", async () => {
    const emp = await h.createTenant({ name: "T463-dnc-emp", role: "employee" });
    const empInv = await overdueInvoice(emp, "T463-E1");
    const ok = await emp.as.patch(`/api/chasing/invoice/${empInv}/do-not-chase`, {
      doNotChase: true,
    });
    expect(ok.status, ok.text).toBe(200);
    expect(await flag(empInv)).toBe(true);

    const viewer = await h.createTenant({ name: "T463-dnc-viewer", role: "viewer" });
    const vInv = await overdueInvoice(viewer, "T463-V1");
    const denied = await viewer.as.patch(`/api/chasing/invoice/${vInv}/do-not-chase`, {
      doNotChase: true,
    });
    expect(denied.status, denied.text).toBe(403);
    expect(await flag(vInv)).toBe(false);
  });

  it("another tenant's invoice id on do-not-chase is a 404", async () => {
    const a = await h.createTenant({ name: "T463-dnc-A", role: "owner" });
    const b = await h.createTenant({ name: "T463-dnc-B" });
    const invB = await overdueInvoice(b, "T463-B1");
    const res = await a.as.patch(`/api/chasing/invoice/${invB}/do-not-chase`, {
      doNotChase: true,
    });
    expect(res.status, res.text).toBe(404);
    expect(await flag(invB)).toBe(false);
  });

  it("an employee's single send returns 200 and records the chase", async () => {
    const t = await h.createTenant({ name: "T463-send-emp", role: "employee" });
    const id = await overdueInvoice(t, "T463-S1");
    const res = await t.as.post(`/api/chasing/send/${id}`, { method: "manual" });
    expect(res.status, res.text).toBe(200);
    expect(await chaseCount(t)).toBe(1);
  });

  it("a viewer is refused on single send and bulk-send; nothing is recorded", async () => {
    const t = await h.createTenant({ name: "T463-viewer", role: "viewer" });
    const id = await overdueInvoice(t, "T463-S2");
    process.env.RESEND_API_KEY = "re_test_t463";
    const one = await t.as.post(`/api/chasing/send/${id}`, { method: "manual" });
    expect(one.status, one.text).toBe(403);
    const bulk = await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
    expect(bulk.status, bulk.text).toBe(403);
    expect(await chaseCount(t)).toBe(0);
    expect(await outboxCount(t)).toBe(0);
  });

  it("an employee's bulk-send queues the overdue reminder in the outbox", async () => {
    const t = await h.createTenant({ name: "T463-bulk-emp", role: "employee" });
    const id = await overdueInvoice(t, "T463-S3");
    process.env.RESEND_API_KEY = "re_test_t463";
    const res = await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
    expect(res.status, res.text).toBe(200);
    expect(res.body).toMatchObject({ queued: 1, results: [{ invoiceId: id, status: "queued" }] });
    expect(await outboxCount(t)).toBe(1);
  });
});
