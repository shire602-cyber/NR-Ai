/**
 * T-368: firm service invoices had no way out of "draft", so paid revenue and NR service A/R
 * were always 0. send / mark-paid / void move them along, scoped to the firm and to clients the
 * caller can see, one conditional UPDATE per transition (concurrent calls are safe). Practice-side
 * records only: no journal entries are written.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

process.env.FIRM_SELF_SIGNUP = "true";

const h = useHarness();
const TRN = "100000000000003";

async function nrOwner() {
  return h.createTenant({ name: "SiOwner", firmRole: "firm_owner" });
}

async function nrStaff(role: "firm_admin" | "preparer" | "reviewer" | "viewer") {
  const t = await h.createTenant({ name: "SiStaff" });
  await h.sql(`UPDATE users SET firm_role = $2 WHERE id = $1`, [t.user.id, role]);
  return t;
}

async function createClient(owner: Tenant, name: string) {
  const r = await owner.as.post("/api/firm/clients", { name, trnVatNumber: TRN });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

/** Log two billable entries and bill them: a draft, time-based invoice. */
async function timeInvoice(owner: Tenant, companyId: string) {
  for (const day of ["2026-11-01", "2026-11-02"]) {
    const t = await owner.as.post("/api/firm/time-entries", {
      companyId,
      entryDate: day,
      minutes: 60,
      hourlyRate: 400,
      description: "Review",
    });
    expect(t.status, t.text).toBe(201);
  }
  const bill = await owner.as.post(`/api/firm/clients/${companyId}/bill-wip`, {});
  expect(bill.status, bill.text).toBe(201);
  return bill.body.invoice as { id: string; total: string | number; status: string };
}

const act = (t: Tenant, id: string, action: string, body: Record<string, unknown> = {}) =>
  t.as.post(`/api/firm/service-invoices/${id}/${action}`, body);

const statusOf = async (id: string) =>
  (await h.sql<{ status: string }>(`SELECT status FROM service_invoices WHERE id = $1`, [id]))[0]
    .status;

describe("T-368 service invoice lifecycle", () => {
  it("walks draft -> sent -> paid, records paid amount and audit, and writes no journal", async () => {
    const owner = await nrOwner();
    const cid = await createClient(owner, "Lifecycle Client");
    const inv = await timeInvoice(owner, cid);
    expect(inv.status).toBe("draft");
    const journalsBefore = await h.sql(`SELECT count(*)::int AS n FROM journal_entries`);

    // Paying a draft is not a legal transition.
    const early = await act(owner, inv.id, "mark-paid");
    expect(early.status, early.text).toBe(409);
    expect(early.body.code ?? early.body.error?.code).toBe("INVALID_STATUS_TRANSITION");

    const sent = await act(owner, inv.id, "send");
    expect(sent.status, sent.text).toBe(200);
    expect(sent.body.invoice.status).toBe("sent");

    const paid = await act(owner, inv.id, "mark-paid");
    expect(paid.status, paid.text).toBe(200);
    expect(paid.body.invoice.status).toBe("paid");
    const [row] = await h.sql<{ paid_amount: string; total: string; paid_at: Date | null }>(
      `SELECT paid_amount, total, paid_at FROM service_invoices WHERE id = $1`,
      [inv.id]
    );
    expect(Number(row.paid_amount)).toBe(Number(row.total));
    expect(Number(row.total)).toBe(840);
    expect(row.paid_at).toBeTruthy();

    const audits = await h.sql<{ action: string }>(
      `SELECT action FROM audit_logs WHERE resource_type = 'service_invoice' AND resource_id = $1 ORDER BY created_at`,
      [inv.id]
    );
    expect(audits.map((a) => a.action)).toEqual(["service_invoice_sent", "service_invoice_paid"]);
    expect(await h.sql(`SELECT count(*)::int AS n FROM journal_entries`)).toEqual(journalsBefore);
  });

  it("rejects illegal transitions with 409 INVALID_STATUS_TRANSITION", async () => {
    const owner = await nrOwner();
    const cid = await createClient(owner, "Illegal Client");
    const inv = await timeInvoice(owner, cid);
    expect((await act(owner, inv.id, "send")).status).toBe(200);
    // sent -> sent
    expect((await act(owner, inv.id, "send")).status).toBe(409);
    expect((await act(owner, inv.id, "mark-paid")).status).toBe(200);
    // paid -> anything
    for (const a of ["send", "mark-paid", "void"]) {
      const r = await act(owner, inv.id, a);
      expect(r.status, `${a}: ${r.text}`).toBe(409);
    }
    expect(await statusOf(inv.id)).toBe("paid");
  });

  it("validates bodies (strict) and unknown ids", async () => {
    const owner = await nrOwner();
    const cid = await createClient(owner, "Body Client");
    const inv = await timeInvoice(owner, cid);
    expect((await act(owner, inv.id, "send", { status: "paid" })).status).toBe(400);
    expect((await act(owner, inv.id, "void", { reason: "" })).status).toBe(400);
    // Malformed ids are refused by the central row-id policy before the handler.
    expect([400, 404]).toContain((await act(owner, "not-a-uuid", "send")).status);
    expect((await act(owner, "00000000-0000-4000-8000-000000000000", "send")).status).toBe(404);
    expect(await statusOf(inv.id)).toBe("draft");
  });

  it("returns 404 for another firm's invoice and leaves it untouched", async () => {
    const owner = await nrOwner();
    const stranger = await h.createTenant({ name: "SiStranger" });
    const [otherFirm] = await h.sql<{ id: string }>(
      `INSERT INTO firms (name, slug, status) VALUES ($1, $2, 'active') RETURNING id`,
      ["Other Firm", `si-other-${Date.now()}`]
    );
    const [eng] = await h.sql<{ id: string }>(
      `INSERT INTO engagements (company_id, firm_id, start_date) VALUES ($1, $2, now()) RETURNING id`,
      [stranger.company.id, otherFirm.id]
    );
    const [foreign] = await h.sql<{ id: string }>(
      `INSERT INTO service_invoices (engagement_id, company_id, firm_id, invoice_number, invoice_date, due_date, total, status)
       VALUES ($1, $2, $3, 'SI-FOREIGN', now(), now(), 100, 'sent') RETURNING id`,
      [eng.id, stranger.company.id, otherFirm.id]
    );
    for (const a of ["send", "mark-paid", "void"]) {
      const r = await act(owner, foreign.id, a);
      expect(r.status, `${a}: ${r.text}`).toBe(404);
    }
    expect(await statusOf(foreign.id)).toBe("sent");
  });

  it("returns 404 for a client the caller cannot see (assigned-only staff)", async () => {
    const owner = await nrOwner();
    const cid = await createClient(owner, "Hidden Client");
    const inv = await timeInvoice(owner, cid);
    // A preparer sees only assigned clients and holds no billing permission at the route, so the
    // scope is exercised through the service with a context that has none assigned.
    const { resolveFirmContext } = await import("../../server/services/firm/scope");
    const { transitionServiceInvoice } = await import("../../server/services/firm/billing.service");
    const staff = await nrStaff("preparer");
    const ctx = (await resolveFirmContext({ id: staff.user.id }))!;
    await expect(transitionServiceInvoice(ctx, inv.id, "send")).rejects.toMatchObject({
      statusCode: 404,
    });
    expect(await statusOf(inv.id)).toBe("draft");
  });

  it("gates on firm.billing.manage: viewer, preparer and reviewer get 403", async () => {
    const owner = await nrOwner();
    const cid = await createClient(owner, "Gate Client");
    const inv = await timeInvoice(owner, cid);
    for (const role of ["viewer", "preparer", "reviewer"] as const) {
      const staff = await nrStaff(role);
      for (const a of ["send", "mark-paid", "void"]) {
        const r = await act(staff, inv.id, a);
        expect(r.status, `${role} ${a}: ${r.text}`).toBe(403);
      }
    }
    expect(await statusOf(inv.id)).toBe("draft");
    // firm_admin holds the permission but sees only assigned clients: an unassigned client's
    // invoice is a 404, not a 403.
    const admin = await nrStaff("firm_admin");
    const hidden = await act(admin, inv.id, "send");
    expect(hidden.status, hidden.text).toBe(404);
    expect(await statusOf(inv.id)).toBe("draft");
  });

  it("concurrent mark-paid succeeds exactly once", async () => {
    const owner = await nrOwner();
    const cid = await createClient(owner, "Race Client");
    const inv = await timeInvoice(owner, cid);
    expect((await act(owner, inv.id, "send")).status).toBe(200);
    const results = await Promise.all(
      Array.from({ length: 4 }, () => act(owner, inv.id, "mark-paid"))
    );
    const codes = results.map((r) => r.status).sort();
    expect(codes, results.map((r) => r.text).join("\n")).toEqual([200, 409, 409, 409]);
    expect(await statusOf(inv.id)).toBe("paid");
  });

  it("paid invoices show up in GET /api/firm/analytics/revenue", async () => {
    const owner = await nrOwner();
    const cid = await createClient(owner, "Revenue Client");
    const before = await owner.as.get("/api/firm/analytics/revenue");
    expect(before.status, before.text).toBe(200);
    const inv = await timeInvoice(owner, cid);
    expect((await act(owner, inv.id, "send")).status).toBe(200);
    expect((await owner.as.get("/api/firm/analytics/revenue")).body.avgRevenuePerClient).toBe(
      before.body.avgRevenuePerClient
    );
    expect((await act(owner, inv.id, "mark-paid")).status).toBe(200);
    const after = await owner.as.get("/api/firm/analytics/revenue");
    expect(after.status, after.text).toBe(200);
    expect(after.body.avgRevenuePerClient).toBeGreaterThan(0);
    const row = (
      after.body.revenueByClient as Array<{ companyId: string; totalRevenue: unknown }>
    ).find((r) => r.companyId === cid);
    // Revenue excludes VAT: the 800 subtotal, not the 840 total.
    expect(Number(row?.totalRevenue)).toBe(800);
  });

  it("revenue ignores a paid invoice another firm issued to a shared client", async () => {
    const owner = await nrOwner();
    const cid = await createClient(owner, "Shared Client");
    const [otherFirm] = await h.sql<{ id: string }>(
      `INSERT INTO firms (name, slug, status) VALUES ($1, $2, 'active') RETURNING id`,
      ["Old Firm", `si-old-${Date.now()}`]
    );
    const [eng] = await h.sql<{ id: string }>(
      `INSERT INTO engagements (company_id, firm_id, start_date) VALUES ($1, $2, now()) RETURNING id`,
      [cid, otherFirm.id]
    );
    await h.sql(
      `INSERT INTO service_invoices (engagement_id, company_id, firm_id, invoice_number, invoice_date, due_date, subtotal, total, status, paid_amount, paid_at)
       VALUES ($1, $2, $3, 'SI-OLDFIRM', now(), now(), 500, 525, 'paid', 525, now())`,
      [eng.id, cid, otherFirm.id]
    );
    const res = await owner.as.get("/api/firm/analytics/revenue");
    expect(res.status, res.text).toBe(200);
    const rows = res.body.revenueByClient as Array<{ companyId: string }>;
    expect(rows.find((r) => r.companyId === cid)).toBeUndefined();
  });

  it("void of a time-based invoice releases its time entries back to WIP, atomically", async () => {
    const owner = await nrOwner();
    const cid = await createClient(owner, "Void Client");
    const inv = await timeInvoice(owner, cid);
    const wipRow = async () =>
      (await owner.as.get("/api/firm/wip")).body.clients.find(
        (c: { companyId: string }) => c.companyId === cid
      );
    expect(await wipRow()).toMatchObject({ unbilledMinutes: 0, wipValue: "0.00" });

    const voided = await act(owner, inv.id, "void", { reason: "Billed in error" });
    expect(voided.status, voided.text).toBe(200);
    expect(voided.body.invoice.status).toBe("void");
    expect(voided.body.releasedTimeEntries).toBe(2);
    expect(await wipRow()).toMatchObject({ unbilledMinutes: 120, wipValue: "800.00" });
    const entries = await h.sql<{ status: string; service_invoice_id: string | null }>(
      `SELECT status, service_invoice_id FROM firm_time_entries WHERE company_id = $1`,
      [cid]
    );
    expect(entries).toHaveLength(2);
    for (const e of entries) {
      expect(e.status).toBe("logged");
      expect(e.service_invoice_id).toBeNull();
    }
    const [audit] = await h.sql<{ details: string }>(
      `SELECT details FROM audit_logs WHERE resource_id = $1 AND action = 'service_invoice_voided'`,
      [inv.id]
    );
    expect(JSON.parse(audit.details).reason).toBe("Billed in error");

    // The released time can be billed again; the voided invoice stays void.
    const rebill = await owner.as.post(`/api/firm/clients/${cid}/bill-wip`, {});
    expect(rebill.status, rebill.text).toBe(201);
    expect(rebill.body.entriesBilled).toBe(2);
    expect(await statusOf(inv.id)).toBe("void");
  });

  it("void of a sent invoice works, and a voided recurring invoice is not re-issued", async () => {
    const owner = await nrOwner();
    const cid = await createClient(owner, "Recurring Client");
    const { resolveFirmContext } = await import("../../server/services/firm/scope");
    const firmId = (await resolveFirmContext({ id: owner.user.id }))!.firmId;
    await h.sql(
      `INSERT INTO engagements (company_id, firm_id, start_date, status, monthly_fee, billing_cycle, next_billing_date)
       VALUES ($1, $2, now(), 'active', 1000, 'monthly', '2026-11-01')`,
      [cid, firmId]
    );
    const run1 = await owner.as.post("/api/firm/billing/run-recurring", { asOf: "2026-11-05" });
    expect(run1.status, run1.text).toBe(200);
    expect(run1.body.created).toBe(1);
    const inv = run1.body.invoices[0] as { id: string };
    expect((await act(owner, inv.id, "send")).status).toBe(200);
    expect((await act(owner, inv.id, "void")).status).toBe(200);
    expect(await statusOf(inv.id)).toBe("void");

    // Rewind the engagement as an operator would to retry the same period: the source_key of the
    // voided invoice still blocks a duplicate.
    await h.sql(`UPDATE engagements SET next_billing_date = '2026-11-01' WHERE company_id = $1`, [
      cid,
    ]);
    const run2 = await owner.as.post("/api/firm/billing/run-recurring", { asOf: "2026-11-05" });
    expect(run2.status, run2.text).toBe(200);
    expect(run2.body.created).toBe(0);
    const rows = await h.sql(`SELECT id FROM service_invoices WHERE company_id = $1`, [cid]);
    expect(rows).toHaveLength(1);
  });

  /** An overdue service invoice, inserted directly (nothing in the app sets "overdue" yet). */
  async function overdueInvoice(owner: Tenant, companyId: string) {
    const { resolveFirmContext } = await import("../../server/services/firm/scope");
    const firmId = (await resolveFirmContext({ id: owner.user.id }))!.firmId;
    const [eng] = await h.sql<{ id: string }>(
      `INSERT INTO engagements (company_id, firm_id, start_date) VALUES ($1, $2, now()) RETURNING id`,
      [companyId, firmId]
    );
    const [row] = await h.sql<{ id: string }>(
      `INSERT INTO service_invoices (engagement_id, company_id, firm_id, invoice_number, invoice_date, due_date, subtotal, total, status)
       VALUES ($1, $2, $3, $4, now(), now(), 100, 105, 'overdue') RETURNING id`,
      [eng.id, companyId, firmId, `SI-OD-${Math.random().toString(36).slice(2, 8)}`]
    );
    return row.id;
  }

  it("an overdue invoice can be marked paid and can be voided (T-386)", async () => {
    const owner = await nrOwner();
    const cid = await createClient(owner, "Overdue Client");
    const payId = await overdueInvoice(owner, cid);
    const paid = await act(owner, payId, "mark-paid");
    expect(paid.status, paid.text).toBe(200);
    expect(paid.body.invoice.status).toBe("paid");
    const [row] = await h.sql<{ paid_amount: string; total: string }>(
      `SELECT paid_amount, total FROM service_invoices WHERE id = $1`,
      [payId]
    );
    expect(Number(row.paid_amount)).toBe(Number(row.total));

    const voidId = await overdueInvoice(owner, cid);
    const voided = await act(owner, voidId, "void", { reason: "Written off" });
    expect(voided.status, voided.text).toBe(200);
    expect(voided.body.invoice.status).toBe("void");

    // An overdue invoice is not re-sent.
    const resendId = await overdueInvoice(owner, cid);
    expect((await act(owner, resendId, "send")).status).toBe(409);
    expect(await statusOf(resendId)).toBe("overdue");
  });

  it("rolls the transition back when the audit write fails inside the transaction (T-386)", async () => {
    const owner = await nrOwner();
    const cid = await createClient(owner, "Rollback Client");
    const inv = await timeInvoice(owner, cid);
    const { resolveFirmContext } = await import("../../server/services/firm/scope");
    const { transitionServiceInvoice } = await import("../../server/services/firm/billing.service");
    const ctx = (await resolveFirmContext({ id: owner.user.id }))!;
    const failingAudit = async () => {
      throw new Error("audit write failed");
    };

    // void also releases the billed time entries in the same transaction: all of it rolls back.
    await expect(transitionServiceInvoice(ctx, inv.id, "void", failingAudit)).rejects.toThrow(
      "audit write failed"
    );
    expect(await statusOf(inv.id)).toBe("draft");
    const billed = await h.sql<{ status: string; service_invoice_id: string | null }>(
      `SELECT status, service_invoice_id FROM firm_time_entries WHERE company_id = $1`,
      [cid]
    );
    expect(billed).toHaveLength(2);
    for (const e of billed) {
      expect(e.status).toBe("billed");
      expect(e.service_invoice_id).toBe(inv.id);
    }

    expect((await act(owner, inv.id, "send")).status).toBe(200);
    await expect(transitionServiceInvoice(ctx, inv.id, "mark-paid", failingAudit)).rejects.toThrow(
      "audit write failed"
    );
    expect(await statusOf(inv.id)).toBe("sent");
    const [row] = await h.sql<{ paid_amount: string | null; paid_at: Date | null }>(
      `SELECT paid_amount, paid_at FROM service_invoices WHERE id = $1`,
      [inv.id]
    );
    expect(Number(row.paid_amount ?? 0)).toBe(0);
    expect(row.paid_at).toBeNull();
  });
});
