import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function newClient(owner: Tenant, name: string) {
  const res = await owner.as.post("/api/firm/clients", { name });
  expect(res.status, res.text).toBe(201);
  return res.body.id as string;
}

async function enrol(userId: string) {
  await h.sql("UPDATE users SET mfa_enabled = true WHERE id = $1", [userId]);
}

describe("T-409 firm pipeline and email-task MFA gaps", () => {
  it("hides a lead on an inaccessible policy-all client and gates lead writes", async () => {
    const { setCompanyMfaPolicy } = await import("../../server/services/security/policy");
    const owner = await h.createTenant({ name: "T409 Owner", firmRole: "firm_owner" });
    const open = await newClient(owner, "T409 Open Client");
    const locked = await newClient(owner, "T409 Locked Client");
    await setCompanyMfaPolicy(locked, "all", owner.user.id);
    const actor = await h.createTenant({ name: "T409 Admin", firmRole: "firm_admin" });
    const assigned = await owner.as.post(`/api/firm/clients/${open}/assign-staff`, {
      staffUserId: actor.user.id,
      action: "assign",
    });
    expect(assigned.status, assigned.text).toBe(200);

    // Seed through the API without a client, then attach the clients directly.
    const ids: string[] = [];
    for (const companyId of [locked, open]) {
      const lead = await owner.as.post("/api/firm/pipeline/leads", { userId: owner.user.id });
      expect(lead.status, lead.text).toBe(201);
      await h.sql("UPDATE firm_leads SET company_id = $1 WHERE id = $2", [companyId, lead.body.id]);
      ids.push(lead.body.id);
    }

    for (const path of ["/api/firm/pipeline/leads", "/api/firm/pipeline"]) {
      const res = await actor.as.get(path);
      expect(res.status, `${path} ${res.text}`).toBe(200);
      const leads = (Array.isArray(res.body) ? res.body : res.body.leads) as Array<{
        companyId: string | null;
      }>;
      expect(
        leads.map((l) => l.companyId),
        path
      ).toEqual([open]);
    }

    // A second admin who is assigned to the locked client is gated on lead writes for it.
    const staff = await h.createTenant({ name: "T409 Locked Admin", firmRole: "firm_admin" });
    await enrol(owner.user.id); // the owner manages the locked client
    const lockedAssign = await owner.as.post(`/api/firm/clients/${locked}/assign-staff`, {
      staffUserId: staff.user.id,
      action: "assign",
    });
    expect(lockedAssign.status, lockedAssign.text).toBe(200);
    const post = await staff.as.post("/api/firm/pipeline/leads", {
      userId: owner.user.id,
      companyId: locked,
    });
    expect(post.status, post.text).toBe(403);
    expect(post.body.code).toBe("MFA_ENROLLMENT_REQUIRED");

    // The stored company of an existing lead is gated on update too.
    const put = await staff.as.put(`/api/firm/pipeline/leads/${ids[0]}`, { notes: "x" });
    expect(put.status, put.text).toBe(403);
    expect(put.body.code).toBe("MFA_ENROLLMENT_REQUIRED");

    // A second unenrolled admin assigned only to the locked client.
    const mover = await h.createTenant({ name: "T409 Mover Admin", firmRole: "firm_admin" });
    const moverAssign = await owner.as.post(`/api/firm/clients/${locked}/assign-staff`, {
      staffUserId: mover.user.id,
      action: "assign",
    });
    expect(moverAssign.status, moverAssign.text).toBe(200);
    const free = await owner.as.post("/api/firm/pipeline/leads", { userId: owner.user.id });
    expect(free.status, free.text).toBe(201);
    const move = await mover.as.put(`/api/firm/pipeline/leads/${free.body.id}`, {
      companyId: locked,
    });
    expect(move.status, move.text).toBe(403);
    expect(move.body.code).toBe("MFA_ENROLLMENT_REQUIRED");
    const del = await mover.as.delete(`/api/firm/pipeline/leads/${ids[0]}`);
    expect(del.status, del.text).toBe(403);
    expect(del.body.code).toBe("MFA_ENROLLMENT_REQUIRED");

    // An admin without access to the locked client cannot update or delete its lead.
    const hiddenPut = await actor.as.put(`/api/firm/pipeline/leads/${ids[0]}`, { notes: "y" });
    expect(hiddenPut.status, hiddenPut.text).toBe(404);
    const hiddenDel = await actor.as.delete(`/api/firm/pipeline/leads/${ids[0]}`);
    expect(hiddenDel.status, hiddenDel.text).toBe(404);

    // Re-checked after enrolment.
    await enrol(staff.user.id);
    const ok = await staff.as.post("/api/firm/pipeline/leads", {
      userId: owner.user.id,
      companyId: locked,
    });
    expect(ok.status, ok.text).toBe(201);
    const okPut = await staff.as.put(`/api/firm/pipeline/leads/${ids[0]}`, { notes: "x" });
    expect(okPut.status, okPut.text).toBe(200);
  });

  it("applies a direct-member company policy to the email-to-task row route", async () => {
    const { setCompanyMfaPolicy } = await import("../../server/services/security/policy");
    const actor = await h.createTenant({ name: "T409 Direct Admin", firmRole: "firm_admin" });
    await setCompanyMfaPolicy(actor.company.id, "all", actor.user.id);
    await h.sql(
      `INSERT INTO client_email_sources (company_id, firm_id, sender_email)
       VALUES ($1, $2, 'sender@example.com')`,
      [actor.company.id, actor.user.id]
    );
    const rows = await h.sql<{ id: string }>(
      `INSERT INTO email_intake_messages
         (company_id, source_id, provider_message_id, from_email, received_at)
       SELECT $1, id, 't409-msg', 'sender@example.com', now()
       FROM client_email_sources WHERE company_id = $1 RETURNING id`,
      [actor.company.id]
    );
    const path = `/api/firm/email-intake/messages/${rows[0].id}/task`;
    const blocked = await actor.as.post(path, {});
    expect(blocked.status, blocked.text).toBe(403);
    expect(blocked.body.code).toBe("MFA_ENROLLMENT_REQUIRED");

    await enrol(actor.user.id);
    const ok = await actor.as.post(path, {});
    expect(ok.status, ok.text).toBe(201);
  });
});
