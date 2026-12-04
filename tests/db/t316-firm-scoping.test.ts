/**
 * T-316 firm scoping hardening:
 *  - firm task assignee must be on the caller's firm roster (null stays allowed);
 *  - a pipeline lead may only reference a user the firm can see, and GET never joins the
 *    name/email of anyone else;
 *  - send-email / send-whatsapp to an inaccessible client is a 404, not a 403.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

process.env.FIRM_SELF_SIGNUP = "true";

const h = useHarness();

async function setup() {
  const owner = await h.createTenant({ name: "T316 owner", firmRole: "firm_owner" });
  const staff = await h.createTenant({ name: "T316 staff" });
  await h.sql(`UPDATE users SET firm_role = 'firm_admin' WHERE id = $1`, [staff.user.id]);
  const created = await owner.as.post("/api/firm/clients", {
    name: `T316 Client ${Math.random().toString(36).slice(2, 8)} LLC`,
  });
  expect(created.status, created.text).toBe(201);
  return { owner, staff, clientId: created.body.id as string };
}

/** A second, non-NR firm owner (its roster row makes the user foreign to NR). */
async function foreignFirmOwner() {
  const owner = await h.createTenant({ name: "T316 FirmB owner" });
  const applied = await owner.as.post("/api/firms/apply", { name: "T316 Second Firm LLC" });
  expect(applied.status, applied.text).toBe(201);
  const admin = await h.createTenant({ name: "T316 platform admin", isAdmin: true });
  const decided = await admin.as.post(`/api/admin/firms/${applied.body.firm.id}/decision`, {
    decision: "approve",
  });
  expect(decided.status, decided.text).toBe(200);
  return Object.assign(owner, { firmId: applied.body.firm.id as string });
}

describe("T-316 firm scoping", () => {
  it("rejects a task assignee outside the firm and accepts own-firm staff or unassigned", async () => {
    const { owner, staff, clientId } = await setup();
    const outsider = await foreignFirmOwner();
    const body = { companyId: clientId, title: "Review", dueDate: "2026-11-20" };

    const foreign = await owner.as.post("/api/firm/tasks", {
      ...body,
      assigneeUserId: outsider.user.id,
    });
    expect(foreign.status, foreign.text).toBe(404);
    const own = await owner.as.post("/api/firm/tasks", { ...body, assigneeUserId: staff.user.id });
    expect(own.status, own.text).toBe(201);
    expect(own.body.task.assigneeUserId).toBe(staff.user.id);
    const none = await owner.as.post("/api/firm/tasks", body);
    expect(none.status, none.text).toBe(201);

    const taskId = none.body.task.id as string;
    const patchForeign = await owner.as.patch(`/api/firm/tasks/${taskId}`, {
      assigneeUserId: outsider.user.id,
    });
    expect(patchForeign.status, patchForeign.text).toBe(404);
    const patchOwn = await owner.as.patch(`/api/firm/tasks/${taskId}`, {
      assigneeUserId: staff.user.id,
    });
    expect(patchOwn.status, patchOwn.text).toBe(200);
    const patchNull = await owner.as.patch(`/api/firm/tasks/${taskId}`, { assigneeUserId: null });
    expect(patchNull.status, patchNull.text).toBe(200);
    expect(patchNull.body.task.assigneeUserId).toBeNull();
  });

  it("refuses a lead for another firm's user and never joins their name or email", async () => {
    const { owner } = await setup();
    const outsider = await foreignFirmOwner();
    const prospect = await h.createTenant({ name: "T316 prospect" });

    const refused = await owner.as.post("/api/firm/pipeline/leads", { userId: outsider.user.id });
    expect(refused.status, refused.text).toBe(404);
    const missing = await owner.as.post("/api/firm/pipeline/leads", {
      userId: "00000000-0000-4000-8000-000000000000",
    });
    expect(missing.status, missing.text).toBe(404);
    const ok = await owner.as.post("/api/firm/pipeline/leads", { userId: prospect.user.id });
    expect(ok.status, ok.text).toBe(201);

    // A row that predates the check (or was written elsewhere) must not leak the foreign identity.
    const [firm] = await h.sql<{ firm_id: string }>(
      `SELECT firm_id FROM firm_leads WHERE id = $1`,
      [ok.body.id]
    );
    await h.sql(
      `INSERT INTO firm_leads (firm_id, user_id, stage, source) VALUES ($1, $2, 'prospect', 'manual')`,
      [firm.firm_id, outsider.user.id]
    );
    for (const url of ["/api/firm/pipeline/leads", "/api/firm/pipeline"]) {
      const list = await owner.as.get(url);
      expect(list.status, list.text).toBe(200);
      const leads = (Array.isArray(list.body) ? list.body : list.body.leads) as Array<{
        userId: string;
        userEmail: string | null;
        userName: string | null;
      }>;
      const foreignLead = leads.find((l) => l.userId === outsider.user.id);
      expect(foreignLead?.userEmail ?? null).toBeNull();
      expect(foreignLead?.userName ?? null).toBeNull();
      expect(list.text).not.toContain(outsider.email);
      const own = leads.find((l) => l.userId === prospect.user.id);
      expect(own?.userEmail).toBe(prospect.email);
    }
  });

  it("answers 404 for send-email and send-whatsapp to a client outside the caller's scope", async () => {
    const { owner } = await setup();
    const other = await h.createTenant({ name: "T316 other tenant" });
    const email = await owner.as.post("/api/firm/comms/send-email", {
      companyId: other.company.id,
      recipientEmail: "x@example.com",
      subject: "s",
      body: "b",
    });
    expect(email.status, email.text).toBe(404);
    const wa = await owner.as.post("/api/firm/comms/send-whatsapp", {
      companyId: other.company.id,
      recipientPhone: "+971500000000",
      body: "b",
    });
    expect(wa.status, wa.text).toBe(404);
    const logged = await h.sql("SELECT 1 FROM client_communications WHERE company_id = $1", [
      other.company.id,
    ]);
    expect(logged).toHaveLength(0);
  });

  it("treats the owner of another firm's client company as foreign: no lead, no name, no prospect", async () => {
    const { owner } = await setup();
    const firmB = await foreignFirmOwner();
    const clientOwner = await h.createTenant({ name: "T316 firm B client owner" });
    const prospect = await h.createTenant({ name: "T316 real prospect" });
    await h.sql(
      `INSERT INTO firm_client_links (firm_id, company_id, status) VALUES ($1, $2, 'active')`,
      [firmB.firmId, clientOwner.company.id]
    );
    // Both look active enough to qualify for the prospects feed.
    for (const t of [clientOwner, prospect]) {
      await h.sql(
        `INSERT INTO receipts (company_id, uploaded_by) SELECT $1::uuid, $2::uuid FROM generate_series(1, 31)`,
        [t.company.id, t.user.id]
      );
      await h.sql(`UPDATE users SET last_login_at = now() WHERE id = $1`, [t.user.id]);
    }

    const refused = await owner.as.post("/api/firm/pipeline/leads", {
      userId: clientOwner.user.id,
    });
    expect(refused.status, refused.text).toBe(404);

    const [firm] = await h.sql<{ id: string }>(`SELECT id FROM firms WHERE is_nr = true LIMIT 1`);
    await h.sql(
      `INSERT INTO firm_leads (firm_id, user_id, stage, source) VALUES ($1, $2, 'prospect', 'manual')`,
      [firm.id, clientOwner.user.id]
    );
    for (const url of ["/api/firm/pipeline/leads", "/api/firm/pipeline"]) {
      const list = await owner.as.get(url);
      expect(list.status, list.text).toBe(200);
      expect(list.text).not.toContain(clientOwner.email);
    }

    const feed = await owner.as.get("/api/firm/pipeline/saas-prospects");
    expect(feed.status, feed.text).toBe(200);
    const ids = (feed.body as Array<{ userId: string }>).map((p) => p.userId);
    expect(ids).toContain(prospect.user.id);
    expect(ids).not.toContain(clientOwner.user.id);
  });

  it("rejects a foreign assignee on email-to-task and accepts own-firm staff", async () => {
    const { owner, staff, clientId } = await setup();
    const outsider = await foreignFirmOwner();
    const [src] = await h.sql<{ id: string }>(
      `INSERT INTO client_email_sources (company_id, firm_id, sender_email, status, created_by)
       VALUES ($1, $2, 'books@client.example', 'active', $2) RETURNING id`,
      [clientId, owner.user.id]
    );
    const messageIds: string[] = [];
    for (const subject of ["one", "two"]) {
      const [m] = await h.sql<{ id: string }>(
        `INSERT INTO email_intake_messages
           (company_id, source_id, provider_message_id, from_email, subject, received_at,
            attachment_count, status)
         VALUES ($1, $2, $3, 'books@client.example', $4, '2026-03-10T08:00:00Z', 1, 'done')
         RETURNING id`,
        [clientId, src.id, `msg-${subject}-${Math.random()}`, subject]
      );
      messageIds.push(m.id);
    }
    const url = (id: string) => `/api/firm/email-intake/messages/${id}/task`;
    const foreign = await owner.as.post(url(messageIds[0]), { assigneeUserId: outsider.user.id });
    expect(foreign.status, foreign.text).toBe(404);
    expect(foreign.body.code).toBe("ASSIGNEE_NOT_FOUND");
    const none = await h.sql(`SELECT 1 FROM firm_tasks WHERE source_key = $1`, [
      `email:${messageIds[0]}`,
    ]);
    expect(none).toHaveLength(0);
    const own = await owner.as.post(url(messageIds[1]), { assigneeUserId: staff.user.id });
    expect(own.status, own.text).toBe(201);
    expect(own.body.task.assigneeUserId).toBe(staff.user.id);
  });

  it("answers 404 CLIENT_NOT_FOUND for a command-center batch with no accessible company, 200 split for a mix (T-396)", async () => {
    const { owner, staff, clientId } = await setup();
    const foreign = await h.createTenant({ name: "T396 foreign tenant" });
    for (const action of ["vat-calculate", "chase-payments", "chase-documents"]) {
      const url = `/api/firm/command-center/batch/${action}`;
      const denied = await owner.as.post(url, { companyIds: [foreign.company.id] });
      expect(denied.status, `${action} ${denied.text}`).toBe(404);
      expect(denied.body.code).toBe("CLIENT_NOT_FOUND");
      expect(denied.body.rejectedCompanyIds).toEqual([foreign.company.id]);

      const mixed = await owner.as.post(url, { companyIds: [clientId, foreign.company.id] });
      expect(mixed.status, `${action} ${mixed.text}`).toBe(200);
      expect(mixed.body.rejectedCompanyIds).toEqual([foreign.company.id]);

      // An unassigned firm_admin never reaches the client scope: firm.bulk.run is firm_owner
      // only, so the role gate answers first (403 on the permission, not on the client).
      const unassigned = await staff.as.post(url, { companyIds: [clientId] });
      expect(unassigned.status, `${action} ${unassigned.text}`).toBe(403);
      expect(unassigned.body.code).toBe("FIRM_PERMISSION_DENIED");
      expect(unassigned.body.rejectedCompanyIds).toBeUndefined();

      // Parity: a random uuid is the same 404 CLIENT_NOT_FOUND as another tenant's company.
      const randomId = randomUUID();
      const unknown = await owner.as.post(url, { companyIds: [randomId] });
      expect(unknown.status, `${action} ${unknown.text}`).toBe(404);
      expect(unknown.body.code).toBe("CLIENT_NOT_FOUND");
      expect(unknown.body.rejectedCompanyIds).toEqual([randomId]);
    }
  });
});
