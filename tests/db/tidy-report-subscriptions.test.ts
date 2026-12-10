/**
 * Tidy report subscriptions when access ends: scheduled report emails stop going to a person who
 * no longer has access, checked again at send time (run, queued mail, retries), while outside
 * addresses typed in on purpose and colleagues keep receiving them.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { insertRow } from "./row-factory";

process.env.FIRM_EXTERNAL_PRACTICES = "true";

const h = useHarness();
const control = vi.hoisted(() => ({ failCheck: false }));

vi.mock("../../server/services/report-render/recipient-access", async (importOriginal) => {
  const real =
    await importOriginal<typeof import("../../server/services/report-render/recipient-access")>();
  return {
    ...real,
    recipientMayReceiveReports: async (companyId: string, address: string) => {
      if (control.failCheck) throw new Error("access check unavailable");
      return real.recipientMayReceiveReports(companyId, address);
    },
  };
});

const EXTERNAL = "outside-accountant@external.test";

async function addMember(owner: Tenant, name: string, role = "accountant") {
  const person = await h.createTenant({ name, emailVerified: true });
  const [row] = await h.sql<{ id: string }>(
    `INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3) RETURNING id`,
    [owner.company.id, person.user.id, role]
  );
  return { person, membershipId: row.id };
}

async function recipientsOf(companyId: string, typed: string[]) {
  const { resolveDeliveryRecipients } =
    await import("../../server/services/report-render/delivery");
  return resolveDeliveryRecipients(companyId, {
    persona: "owner",
    recipients: typed.join(", "),
  } as never);
}

async function queueMail(companyId: string, userId: string, to: string) {
  const { enqueueEmail } = await import("../../server/outbox");
  const runId = await insertRow(h.sql, "company_report_delivery_runs", { companyId, userId });
  const mail = await enqueueEmail({
    to,
    subject: "Pack",
    html: "<p>numbers</p>",
    companyId,
    category: "report_delivery",
    relatedEntityType: "report_delivery_run",
    relatedEntityId: runId,
    idempotencyKey: `tidy-${randomBytes(6).toString("hex")}`,
  });
  await h.sql(`UPDATE email_outbox SET status = 'queued' WHERE id = $1`, [mail.id]);
  return mail.id;
}

describe("tidy report subscriptions when access ends", () => {
  it("a removed team member drops out of typed recipients; outside addresses stay", async () => {
    const owner = await h.createTenant({ name: "TidyOwner", emailVerified: true });
    const { person, membershipId } = await addMember(owner, "TidyMember");
    const typed = [person.email, EXTERNAL];
    expect(await recipientsOf(owner.company.id, typed)).toEqual(
      expect.arrayContaining([person.email.toLowerCase(), EXTERNAL])
    );

    const removed = await owner.as.delete(
      `/api/companies/${owner.company.id}/team/${membershipId}`
    );
    expect(removed.status, removed.text).toBe(204);

    expect(await recipientsOf(owner.company.id, typed)).toEqual([EXTERNAL]);
  });

  it("a queued email to a removed member is cancelled, others are sent, and a failed check holds the send", async () => {
    const owner = await h.createTenant({ name: "TidyQueue", emailVerified: true });
    const { person, membershipId } = await addMember(owner, "TidyQueueMember");
    const { processOutbox, setEmailTransportOverride } = await import("../../server/outbox");
    const sent: string[] = [];
    setEmailTransportOverride({
      name: "test",
      send: async (m) => {
        sent.push(m.to);
        return { providerMessageId: "t" };
      },
    });
    try {
      const memberMail = await queueMail(owner.company.id, owner.user.id, person.email);
      const outsideMail = await queueMail(owner.company.id, owner.user.id, EXTERNAL);
      // Access ends by a path that leaves the lists alone: only the send-time check protects.
      // The person edited a subscription earlier, which is the trace the check relies on.
      await h.sql(
        `INSERT INTO company_report_delivery_subscriptions (company_id, subscription_id, enabled, created_by)
         VALUES ($1, 'tidy-trace', true, $2)`,
        [owner.company.id, person.user.id]
      );
      await h.sql(`DELETE FROM company_users WHERE id = $1`, [membershipId]);

      control.failCheck = true;
      await processOutbox(50);
      control.failCheck = false;
      expect(sent).toEqual([]);
      const held = await h.sql<{ id: string; status: string }>(
        `SELECT id, status FROM email_outbox WHERE id = ANY($1::uuid[])`,
        [[memberMail, outsideMail]]
      );
      expect(held.map((r) => r.status).sort()).toEqual(["retrying", "retrying"]);

      await h.sql(
        `UPDATE email_outbox SET next_attempt_at = now() - interval '1 minute' WHERE id = ANY($1::uuid[])`,
        [[memberMail, outsideMail]]
      );
      await processOutbox(50);
      const rows = await h.sql<{ id: string; status: string }>(
        `SELECT id, status FROM email_outbox WHERE id = ANY($1::uuid[])`,
        [[memberMail, outsideMail]]
      );
      const byId = Object.fromEntries(rows.map((r) => [r.id, r.status]));
      expect(byId[memberMail]).toBe("cancelled");
      expect(byId[outsideMail]).toBe("sent");
      expect(sent).toEqual([EXTERNAL]);
    } finally {
      control.failCheck = false;
      setEmailTransportOverride(null);
    }
  });

  it("unassigning one staff member leaves colleagues and their other clients alone", async () => {
    const firmOwner = await h.createTenant({ name: "TidyFirmOwner", emailVerified: true });
    const [firm] = await h.sql<{ id: string }>(
      `INSERT INTO firms (name, slug, status, is_nr) VALUES ($1, $2, 'active', false) RETURNING id`,
      [`Tidy ${randomBytes(3).toString("hex")}`, `tidy-${randomBytes(4).toString("hex")}`]
    );
    await h.sql(`INSERT INTO firm_members (firm_id, user_id, role) VALUES ($1, $2, 'firm_owner')`, [
      firm.id,
      firmOwner.user.id,
    ]);
    const staff = [
      await h.createTenant({ name: "TidyStaffOne", emailVerified: true }),
      await h.createTenant({ name: "TidyStaffTwo", emailVerified: true }),
    ];
    for (const s of staff) {
      const r = await firmOwner.as.post("/api/firm/members", {
        email: s.email,
        role: "firm_admin",
      });
      expect(r.status, r.text).toBe(201);
    }
    const clients = [
      await h.createTenant({ name: "TidyClientA", emailVerified: true }),
      await h.createTenant({ name: "TidyClientB", emailVerified: true }),
    ];
    for (const client of clients) {
      const sent = await firmOwner.as.post("/api/firm/client-links", {
        inviteeEmail: client.email,
      });
      expect(sent.status, sent.text).toBe(201);
      const accepted = await client.as.post(`/api/firm-invitations/${sent.body.link.id}/accept`, {
        companyId: client.company.id,
      });
      expect(accepted.status, accepted.text).toBe(200);
      for (const s of staff) {
        const assigned = await firmOwner.as.post(
          `/api/firm/clients/${client.company.id}/assign-staff`,
          { staffUserId: s.user.id, action: "assign" }
        );
        expect(assigned.status, assigned.text).toBe(200);
        const approved = await client.as.post(
          `/api/companies/${client.company.id}/firm-staff-requests/${assigned.body.requestId}/approve`,
          {}
        );
        expect(approved.status, approved.text).toBe(200);
      }
    }
    const typed = [staff[0].email, staff[1].email, EXTERNAL];
    const [a, b] = clients.map((c) => c.company.id);
    expect(await recipientsOf(a, typed)).toHaveLength(3);

    const un = await firmOwner.as.post(`/api/firm/clients/${a}/assign-staff`, {
      staffUserId: staff[0].user.id,
      action: "unassign",
    });
    expect(un.status, un.text).toBe(200);

    expect((await recipientsOf(a, typed)).sort()).toEqual(
      [staff[1].email.toLowerCase(), EXTERNAL].sort()
    );
    // The same person still serves the other client.
    expect(await recipientsOf(b, typed)).toHaveLength(3);
  });

  async function typedList(companyId: string, list: string[], id = "tidy-list") {
    await h.sql(
      `INSERT INTO company_report_delivery_subscriptions (company_id, subscription_id, enabled, recipients_override)
       VALUES ($1, $2, true, $3)`,
      [companyId, id, list.join(", ")]
    );
  }
  const listOf = async (companyId: string, id = "tidy-list") =>
    (
      await h.sql<{ recipients_override: string }>(
        `SELECT recipients_override FROM company_report_delivery_subscriptions WHERE company_id = $1 AND subscription_id = $2`,
        [companyId, id]
      )
    )[0].recipients_override;

  it("a removed member with no trace is taken out of the lists; a sole address leaves an empty list that sends to nobody", async () => {
    const owner = await h.createTenant({ name: "TidyList", emailVerified: true });
    const { person, membershipId } = await addMember(owner, "TidyListMember");
    const colleague = await addMember(owner, "TidyListColleague");
    await typedList(owner.company.id, [person.email, colleague.person.email, EXTERNAL]);
    await typedList(owner.company.id, [person.email], "tidy-sole");

    // A role change keeps the lists as they are.
    const changed = await owner.as.put(`/api/companies/${owner.company.id}/team/${membershipId}`, {
      role: "viewer",
    });
    expect(changed.status, changed.text).toBe(200);
    expect(await listOf(owner.company.id)).toContain(person.email);

    const removed = await owner.as.delete(
      `/api/companies/${owner.company.id}/team/${membershipId}`
    );
    expect(removed.status, removed.text).toBe(204);
    const kept = await listOf(owner.company.id);
    expect(kept).not.toContain(person.email);
    expect(kept).toContain(colleague.person.email);
    expect(kept).toContain(EXTERNAL);
    expect(await listOf(owner.company.id, "tidy-sole")).toBe("No recipients");
    expect(await recipientsOf(owner.company.id, ["No recipients"])).toEqual([]);
  });

  it("a roster-removed partner with no activity is taken out; a colleague and a person who keeps access another way are not", async () => {
    const firmOwner = await h.createTenant({ name: "TidyRosterOwner", emailVerified: true });
    const [firm] = await h.sql<{ id: string }>(
      `INSERT INTO firms (name, slug, status, is_nr) VALUES ($1, $2, 'active', false) RETURNING id`,
      [`Tidy ${randomBytes(3).toString("hex")}`, `tidy-${randomBytes(4).toString("hex")}`]
    );
    await h.sql(`INSERT INTO firm_members (firm_id, user_id, role) VALUES ($1, $2, 'firm_owner')`, [
      firm.id,
      firmOwner.user.id,
    ]);
    const [gone, colleague, direct] = [
      await h.createTenant({ name: "TidyGone", emailVerified: true }),
      await h.createTenant({ name: "TidyColleague", emailVerified: true }),
      await h.createTenant({ name: "TidyDirect", emailVerified: true }),
    ];
    const client = await h.createTenant({ name: "TidyRosterClient", emailVerified: true });
    for (const s of [gone, colleague, direct]) {
      const r = await firmOwner.as.post("/api/firm/members", {
        email: s.email,
        role: "firm_admin",
      });
      expect(r.status, r.text).toBe(201);
    }
    const sent = await firmOwner.as.post("/api/firm/client-links", { inviteeEmail: client.email });
    const accepted = await client.as.post(`/api/firm-invitations/${sent.body.link.id}/accept`, {
      companyId: client.company.id,
    });
    expect(accepted.status, accepted.text).toBe(200);
    for (const s of [gone, colleague]) {
      const assigned = await firmOwner.as.post(
        `/api/firm/clients/${client.company.id}/assign-staff`,
        { staffUserId: s.user.id, action: "assign" }
      );
      expect(assigned.status, assigned.text).toBe(200);
      const approved = await client.as.post(
        `/api/companies/${client.company.id}/firm-staff-requests/${assigned.body.requestId}/approve`,
        {}
      );
      expect(approved.status, approved.text).toBe(200);
    }
    await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
      client.company.id,
      direct.user.id,
    ]);
    await typedList(client.company.id, [gone.email, colleague.email, direct.email, EXTERNAL]);
    // An unrelated company where the same address is an outside recipient on purpose.
    const unrelated = await h.createTenant({ name: "TidyUnrelated", emailVerified: true });
    await typedList(unrelated.company.id, [gone.email, EXTERNAL]);

    const del = await firmOwner.as.delete(`/api/firm/members/${gone.user.id}`);
    expect(del.status, del.text).toBe(200);
    const left = await listOf(client.company.id);
    expect(left).not.toContain(gone.email);
    for (const keep of [colleague.email, direct.email, EXTERNAL]) expect(left).toContain(keep);
    expect(await listOf(unrelated.company.id)).toContain(gone.email);
    const del2 = await firmOwner.as.delete(`/api/firm/members/${direct.user.id}`);
    expect(del2.status, del2.text).toBe(200);
    expect(await listOf(client.company.id)).toContain(direct.email);
  });

  it("NR staff leaving the roster are taken out of every client list that names them", async () => {
    const nrOwner = await h.createTenant({ name: "TidyNrOwner", firmRole: "firm_owner" });
    const nrStaff = await h.createTenant({ name: "TidyNrStaff", firmRole: "firm_admin" });
    const created = await nrOwner.as.post("/api/firm/clients", { name: "Tidy NR client" });
    expect(created.status, created.text).toBe(201);
    const other = await nrOwner.as.post("/api/firm/clients", { name: "Tidy NR client two" });
    expect(other.status, other.text).toBe(201);
    for (const c of [created.body.id, other.body.id]) {
      const assigned = await nrOwner.as.post(`/api/firm/clients/${c}/assign-staff`, {
        staffUserId: nrStaff.user.id,
        action: "assign",
      });
      expect(assigned.status, assigned.text).toBe(200);
      expect((await nrStaff.as.get(`/api/companies/${c}/accounts`)).status).toBe(200);
      await typedList(c, [nrStaff.email, EXTERNAL]);
    }
    const del = await nrOwner.as.delete(`/api/firm/members/${nrStaff.user.id}`);
    expect(del.status, del.text).toBe(200);
    for (const c of [created.body.id, other.body.id]) {
      const left = await listOf(c);
      expect(left).not.toContain(nrStaff.email);
      expect(left).toContain(EXTERNAL);
    }
  });

  it("removal cancels report mail waiting for that address; an admin email correction swaps the address, a delete drops it", async () => {
    const owner = await h.createTenant({ name: "TidyAdminOwner", emailVerified: true });
    const admin = await h.createTenant({ name: "TidyAdmin", isAdmin: true });
    const { person, membershipId } = await addMember(owner, "TidyAdminMember");
    const other = await addMember(owner, "TidyAdminOther");
    await typedList(owner.company.id, [person.email, other.person.email, EXTERNAL]);
    const queued = await queueMail(owner.company.id, owner.user.id, person.email);

    const fixed = `fixed-${randomBytes(3).toString("hex")}@harness.test`;
    const patched = await admin.as.patch(`/api/admin/users/${other.person.user.id}`, {
      email: fixed,
    });
    expect(patched.status, patched.text).toBe(200);
    const swapped = await listOf(owner.company.id);
    expect(swapped).toContain(fixed);
    expect(swapped).not.toContain(other.person.email);

    const removed = await owner.as.delete(
      `/api/companies/${owner.company.id}/team/${membershipId}`
    );
    expect(removed.status, removed.text).toBe(204);
    const [mail] = await h.sql<{ status: string }>(
      `SELECT status FROM email_outbox WHERE id = $1`,
      [queued]
    );
    expect(mail.status).toBe("cancelled");

    // A bare account (no other records) deleted by an admin is dropped from the lists.
    const bare = `bare-${randomBytes(3).toString("hex")}@harness.test`;
    const bareId = await insertRow(
      h.sql,
      "users",
      { companyId: owner.company.id, userId: owner.user.id },
      { email: bare }
    );
    await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'viewer')`, [
      owner.company.id,
      bareId,
    ]);
    await h.sql(
      `UPDATE company_report_delivery_subscriptions SET recipients_override = recipients_override || ', ' || $2
        WHERE company_id = $1 AND subscription_id = 'tidy-list'`,
      [owner.company.id, bare]
    );
    const deleted = await admin.as.delete(`/api/admin/users/${bareId}`);
    expect(deleted.status, deleted.text).toBe(200);
    const final = await listOf(owner.company.id);
    expect(final).not.toContain(bare);
    expect(final).toContain(EXTERNAL);
  });
});
