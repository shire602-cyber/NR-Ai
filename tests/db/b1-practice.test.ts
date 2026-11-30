/**
 * B1: accounting-practice package. External practices (firms rows that are not NR) serve many
 * customers, a person can sit on several rosters, the client owner approves staff and sets scope
 * and dates, and Practice itself is sold through a quote that grants no access to any books.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { insertRow } from "./row-factory";

// Practice package: external practices are switched on for these tests (off by default, X6b).
process.env.FIRM_EXTERNAL_PRACTICES = "true";
// A small window so the quote rate limit can be exercised; set before the app is built.
process.env.RL_PUBLIC_PRACTICE_QUOTE_MAX = "5";

const h = useHarness();

interface Firm {
  id: string;
  name: string;
  owner: Tenant;
}

async function makeFirm(label: string): Promise<Firm> {
  const owner = await h.createTenant({ name: `${label} owner`, emailVerified: true });
  const name = `${label} Practice ${randomBytes(3).toString("hex")}`;
  const [firm] = await h.sql<{ id: string }>(
    `INSERT INTO firms (name, slug, status, is_nr) VALUES ($1, $2, 'active', false) RETURNING id`,
    [name, `${label.toLowerCase()}-${randomBytes(4).toString("hex")}`]
  );
  await h.sql(`INSERT INTO firm_members (firm_id, user_id, role) VALUES ($1, $2, 'firm_owner')`, [
    firm.id,
    owner.user.id,
  ]);
  return { id: firm.id, name, owner };
}

/** The person joins a roster by the owner adding them (first practice) with the given role. */
async function addToRoster(firm: Firm, person: Tenant, role: string) {
  const res = await firm.owner.as.post("/api/firm/members", { email: person.email, role });
  expect(res.status, res.text).toBe(201);
}

async function inviteToRoster(firm: Firm, person: Tenant, role: string) {
  const res = await firm.owner.as.post("/api/firm/member-invitations", {
    email: person.email,
    role,
  });
  expect(res.status, res.text).toBe(201);
  return res.body.invitation.id as string;
}

async function linkClient(
  firm: Firm,
  client: Tenant,
  accept: Record<string, unknown> = {},
  invite: Record<string, unknown> = {}
) {
  const sent = await firm.owner.as.post("/api/firm/client-links", {
    inviteeEmail: client.email,
    ...invite,
  });
  expect(sent.status, sent.text).toBe(201);
  const linkId = sent.body.link.id as string;
  const accepted = await client.as.post(`/api/firm-invitations/${linkId}/accept`, {
    companyId: client.company.id,
    ...accept,
  });
  expect(accepted.status, accepted.text).toBe(200);
  return { linkId, companyId: client.company.id };
}

/** Assign staff to a client and walk the client owner approval. */
async function assignAndApprove(
  firm: Firm,
  client: Tenant,
  staff: Tenant,
  headers: Record<string, string> = {}
) {
  const assigned = await firm.owner.as.post(
    `/api/firm/clients/${client.company.id}/assign-staff`,
    { staffUserId: staff.user.id, action: "assign" },
    { headers }
  );
  expect(assigned.status, assigned.text).toBe(200);
  expect(assigned.body.status).toBe("pending_owner_approval");
  const approved = await client.as.post(
    `/api/companies/${client.company.id}/firm-staff-requests/${assigned.body.requestId}/approve`,
    {}
  );
  expect(approved.status, approved.text).toBe(200);
}

const accountsOf = (companyId: string) => `/api/companies/${companyId}/accounts`;
const idsOf = (rows: Array<{ id: string }>) => rows.map((r) => r.id).sort();

describe("[B1] overlapping staff across two practices", () => {
  it("an unassigned reviewer sees no records, counts or exports of the other practice's clients", async () => {
    const A = await makeFirm("Alpha");
    const B = await makeFirm("Bravo");
    const a1 = await h.createTenant({ name: "ClientA1" });
    const a2 = await h.createTenant({ name: "ClientA2" });
    const b1 = await h.createTenant({ name: "ClientB1" });
    await linkClient(A, a1);
    await linkClient(A, a2);
    await linkClient(B, b1);

    // One person on both rosters: the first by the owner adding them, the second by invitation.
    const reviewer = await h.createTenant({ name: "Reviewer", emailVerified: true });
    await addToRoster(A, reviewer, "reviewer");
    const invitationId = await inviteToRoster(B, reviewer, "reviewer");
    const accepted = await reviewer.as.post(
      `/api/firm-member-invitations/${invitationId}/accept`,
      {}
    );
    expect(accepted.status, accepted.text).toBe(200);
    expect(
      await h.sql(`SELECT 1 FROM firm_members WHERE user_id = $1`, [reviewer.user.id])
    ).toHaveLength(2);

    await assignAndApprove(A, a1, reviewer);

    const inA = { headers: { "x-firm-id": A.id } };
    const inB = { headers: { "x-firm-id": B.id } };

    // Listing and count in Firm A: exactly the assigned client.
    const listA = await reviewer.as.get("/api/firm/clients", inA);
    expect(listA.status, listA.text).toBe(200);
    expect(idsOf(listA.body.clients ?? listA.body)).toEqual([a1.company.id]);
    // Firm B: unassigned, so nothing at all, whatever the A assignment says.
    const listB = await reviewer.as.get("/api/firm/clients", inB);
    expect(listB.status, listB.text).toBe(200);
    expect(idsOf(listB.body.clients ?? listB.body)).toEqual([]);
    const health = await reviewer.as.get("/api/firm/analytics/client-health-summary", inB);
    expect(health.status).toBe(200);
    expect(health.body.healthDistribution).toEqual({ healthy: 0, attention: 0, critical: 0 });

    // Exports and detail: the unassigned client of A, and B's client from either roster.
    const pack = (companyId: string) =>
      `/api/firm/clients/${companyId}/filing-pack?filingType=vat201&periodStart=2026-01-01&periodEnd=2026-03-31`;
    expect((await reviewer.as.get(pack(a2.company.id), inA)).status).toBeGreaterThanOrEqual(403);
    expect((await reviewer.as.get(pack(b1.company.id), inA)).status).toBe(404);
    expect((await reviewer.as.get(pack(b1.company.id), inB)).status).toBeGreaterThanOrEqual(403);
    expect((await reviewer.as.get(pack(a1.company.id), inB)).status).toBe(404);
    // Raw company routes: no membership in a2 or b1 exists, and a1 does.
    expect((await reviewer.as.get(accountsOf(a1.company.id))).status).toBe(200);
    expect((await reviewer.as.get(accountsOf(a2.company.id))).status).toBeGreaterThanOrEqual(403);
    expect((await reviewer.as.get(accountsOf(b1.company.id))).status).toBeGreaterThanOrEqual(403);

    // Naming a practice the person is not on never falls back to another one.
    const stranger = await reviewer.as.get("/api/firm/clients", {
      headers: { "x-firm-id": randomUUID() },
    });
    expect(stranger.status).toBe(403);
  });
});

describe("[B1] revocation re-evaluates authority", () => {
  it("after the owner revokes mid-session, reads, writes, exports and queued deliveries are refused", async () => {
    const A = await makeFirm("Revoker");
    const client = await h.createTenant({ name: "RevokedClient" });
    const { linkId, companyId } = await linkClient(A, client);
    const staff = await h.createTenant({ name: "RevStaff" });
    await addToRoster(A, staff, "firm_admin");
    await assignAndApprove(A, client, staff);

    const pack = `/api/firm/clients/${companyId}/filing-pack?filingType=vat201&periodStart=2026-01-01&periodEnd=2026-03-31`;
    const write = () =>
      staff.as.post(accountsOf(companyId), {
        code: "9101",
        nameEn: "B1 write probe",
        type: "expense",
        subType: "operating_expense",
      });
    expect((await staff.as.get(accountsOf(companyId))).status).toBe(200);
    expect((await staff.as.get(pack)).status).toBe(200);
    expect((await write()).status).toBeLessThan(300);

    // A delivery the staff member queued, and one the client owner queued.
    const { enqueueEmail, processOutbox, setEmailTransportOverride } =
      await import("../../server/outbox");
    const sent: string[] = [];
    setEmailTransportOverride({
      name: "test",
      send: async (m) => {
        sent.push(m.to);
        return { providerMessageId: "t" };
      },
    });
    try {
      const queue = async (queuedBy: string, to: string) => {
        const run = await insertRow(
          h.sql,
          "company_report_delivery_runs",
          {
            companyId,
            userId: queuedBy,
          },
          { queued_by: queuedBy }
        );
        const mail = await enqueueEmail({
          to,
          subject: "Monthly pack",
          html: "<p>numbers</p>",
          companyId,
          category: "report_delivery",
          relatedEntityType: "report_delivery_run",
          relatedEntityId: run,
          idempotencyKey: `b1-${randomUUID()}`,
        });
        await h.sql(`UPDATE email_outbox SET status = 'queued' WHERE id = $1`, [mail.id]);
        return mail.id;
      };
      const staffMail = await queue(staff.user.id, "practice@revoker.test");
      const ownerMail = await queue(client.user.id, "owner@client.test");

      const revoked = await client.as.post(
        `/api/companies/${companyId}/firm-links/${linkId}/revoke`,
        {}
      );
      expect(revoked.status, revoked.text).toBe(200);

      expect((await staff.as.get(accountsOf(companyId))).status).toBeGreaterThanOrEqual(403);
      expect((await write()).status).toBeGreaterThanOrEqual(403);
      expect((await staff.as.get(pack)).status).toBeGreaterThanOrEqual(403);

      await processOutbox(50);
      const rows = await h.sql<{ id: string; status: string }>(
        `SELECT id, status FROM email_outbox WHERE id = ANY($1::uuid[])`,
        [[staffMail, ownerMail]]
      );
      const byId = Object.fromEntries(rows.map((r) => [r.id, r.status]));
      expect(byId[staffMail]).toBe("cancelled");
      expect(byId[ownerMail]).toBe("sent");
      expect(sent).not.toContain("practice@revoker.test");
      expect(sent).toContain("owner@client.test");
    } finally {
      setEmailTransportOverride(null);
    }
  });

  it("revoking a practice grant keeps a direct accountant membership", async () => {
    const A = await makeFirm("Preserve");
    const client = await h.createTenant({ name: "PreserveClient" });
    const { linkId, companyId } = await linkClient(A, client);
    const both = await h.createTenant({ name: "BothWays" });
    const only = await h.createTenant({ name: "FirmOnly" });
    // `both` was already the client's own accountant before the practice arrived.
    await h.sql(
      `INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'accountant')`,
      [companyId, both.user.id]
    );
    await addToRoster(A, both, "firm_admin");
    await addToRoster(A, only, "firm_admin");
    await assignAndApprove(A, client, both);
    await assignAndApprove(A, client, only);
    expect((await only.as.get(accountsOf(companyId))).status).toBe(200);

    const revoked = await client.as.post(
      `/api/companies/${companyId}/firm-links/${linkId}/revoke`,
      {}
    );
    expect(revoked.status, revoked.text).toBe(200);
    expect((await both.as.get(accountsOf(companyId))).status).toBe(200);
    expect((await only.as.get(accountsOf(companyId))).status).toBeGreaterThanOrEqual(403);
    expect(
      await h.sql(`SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2`, [
        companyId,
        both.user.id,
      ])
    ).toHaveLength(1);
  });
});

describe("[B1] stale, forwarded and reused invitations fail safely", () => {
  it("client invitations: wrong user, expired, used and withdrawn", async () => {
    const A = await makeFirm("Inviter");
    const client = await h.createTenant({ name: "Invitee" });
    const forwardedTo = await h.createTenant({ name: "Forwarded" });
    const send = async () => {
      const res = await A.owner.as.post("/api/firm/client-links", { inviteeEmail: client.email });
      expect(res.status, res.text).toBe(201);
      return res.body.link.id as string;
    };
    const accept = (who: Tenant, id: string) =>
      who.as.post(`/api/firm-invitations/${id}/accept`, { companyId: who.company.id });

    const forwarded = await send();
    const wrong = await accept(forwardedTo, forwarded);
    expect(wrong.status).toBe(404);
    expect(
      await h.sql(`SELECT 1 FROM firm_client_links WHERE id = $1 AND status = 'invited'`, [
        forwarded,
      ])
    ).toHaveLength(1);

    await h.sql(
      `UPDATE firm_client_links SET invite_expires_at = now() - interval '1 hour' WHERE id = $1`,
      [forwarded]
    );
    const expired = await accept(client, forwarded);
    expect(expired.status).toBe(410);
    const listed = await client.as.get("/api/firm-invitations");
    expect(listed.body.invitations.map((i: { id: string }) => i.id)).not.toContain(forwarded);

    const fresh = await send();
    expect((await accept(client, fresh)).status).toBe(200);
    expect((await accept(client, fresh)).status).toBe(404);

    const other = await h.createTenant({ name: "Withdrawn" });
    const created = await A.owner.as.post("/api/firm/client-links", { inviteeEmail: other.email });
    const withdrawn = await A.owner.as.delete(`/api/firm/client-links/${created.body.link.id}`);
    expect(withdrawn.status, withdrawn.text).toBe(200);
    expect((await accept(other, created.body.link.id)).status).toBe(404);
  });

  it("roster invitations: wrong user, expired, used and revoked", async () => {
    const A = await makeFirm("RosterInviter");
    const person = await h.createTenant({ name: "Joiner", emailVerified: true });
    const forwardedTo = await h.createTenant({ name: "Nosy" });
    const accept = (who: Tenant, id: string) =>
      who.as.post(`/api/firm-member-invitations/${id}/accept`, {});

    const id = await inviteToRoster(A, person, "preparer");
    expect((await accept(forwardedTo, id)).status).toBe(404);
    await h.sql(
      `UPDATE firm_member_invitations SET expires_at = now() - interval '1 minute' WHERE id = $1`,
      [id]
    );
    expect((await accept(person, id)).status).toBe(410);
    expect(
      await h.sql(`SELECT 1 FROM firm_members WHERE user_id = $1`, [person.user.id])
    ).toHaveLength(0);

    const again = await inviteToRoster(A, person, "preparer");
    expect((await accept(person, again)).status).toBe(200);
    expect((await accept(person, again)).status).toBe(404);

    const other = await h.createTenant({ name: "Revoked", emailVerified: true });
    const revokedId = await inviteToRoster(A, other, "viewer");
    const revoked = await A.owner.as.delete(`/api/firm/member-invitations/${revokedId}`);
    expect(revoked.status, revoked.text).toBe(200);
    expect((await accept(other, revokedId)).status).toBe(404);

    // NR staff and platform admins keep their internal privileges separate.
    const nr = await h.createTenant({ name: "NrStaff", firmRole: "firm_admin" });
    const nrInvite = await inviteToRoster(A, nr, "viewer");
    expect((await accept(nr, nrInvite)).status).toBe(409);
  });
});

describe("[B1] scope, dates and owner approval", () => {
  it("a link outside its dates grants nothing; the owner's own access and a later window restore it", async () => {
    const A = await makeFirm("Windowed");
    const client = await h.createTenant({ name: "WindowClient" });
    const endsAt = new Date(Date.now() + 7 * 86_400_000).toISOString();
    const { linkId, companyId } = await linkClient(A, client, { endsAt });
    const staff = await h.createTenant({ name: "WindowStaff" });
    await addToRoster(A, staff, "firm_admin");
    await assignAndApprove(A, client, staff);
    expect((await staff.as.get(accountsOf(companyId))).status).toBe(200);
    expect(
      idsOf(
        (await A.owner.as.get("/api/firm/clients")).body.clients ??
          (await A.owner.as.get("/api/firm/clients")).body
      )
    ).toContain(companyId);

    // Time passes: the end date is now behind us.
    await h.sql(
      `UPDATE firm_client_links SET ends_at = now() - interval '1 minute', starts_at = now() - interval '2 days' WHERE id = $1`,
      [linkId]
    );
    expect((await staff.as.get(accountsOf(companyId))).status).toBeGreaterThanOrEqual(403);
    const list = await A.owner.as.get("/api/firm/clients");
    expect(idsOf(list.body.clients ?? list.body)).not.toContain(companyId);
    expect((await client.as.get(accountsOf(companyId))).status).toBe(200);

    // The owner extends the window; the next request is authorised again.
    const patched = await client.as.patch(`/api/companies/${companyId}/firm-links/${linkId}`, {
      endsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    expect(patched.status, patched.text).toBe(200);
    expect((await staff.as.get(accountsOf(companyId))).status).toBe(200);

    // Not yet started is the same as not granted.
    await h.sql(`UPDATE firm_client_links SET starts_at = now() + interval '1 day' WHERE id = $1`, [
      linkId,
    ]);
    expect((await staff.as.get(accountsOf(companyId))).status).toBeGreaterThanOrEqual(403);
  });

  it("staff need the client owner's approval, and the link level caps what they can do", async () => {
    const A = await makeFirm("Approval");
    const client = await h.createTenant({ name: "ApprovalClient" });
    const { companyId } = await linkClient(A, client, { accessLevel: "view" });
    const staff = await h.createTenant({ name: "ApprovalStaff" });
    await addToRoster(A, staff, "firm_admin");

    const assigned = await A.owner.as.post(`/api/firm/clients/${companyId}/assign-staff`, {
      staffUserId: staff.user.id,
      action: "assign",
    });
    expect(assigned.body.status).toBe("pending_owner_approval");
    expect(
      await h.sql(`SELECT 1 FROM firm_staff_assignments WHERE user_id = $1`, [staff.user.id])
    ).toHaveLength(0);
    expect(
      await h.sql(`SELECT 1 FROM company_users WHERE user_id = $1 AND company_id = $2`, [
        staff.user.id,
        companyId,
      ])
    ).toHaveLength(0);
    expect((await staff.as.get(accountsOf(companyId))).status).toBeGreaterThanOrEqual(403);
    // Only the client owner can decide.
    const byFirm = await A.owner.as.post(
      `/api/companies/${companyId}/firm-staff-requests/${assigned.body.requestId}/approve`,
      {}
    );
    expect(byFirm.status).toBeGreaterThanOrEqual(403);

    const approved = await client.as.post(
      `/api/companies/${companyId}/firm-staff-requests/${assigned.body.requestId}/approve`,
      {}
    );
    expect(approved.status, approved.text).toBe(200);
    // firm_admin would be an accountant; the view level caps it to read only.
    expect((await staff.as.get(accountsOf(companyId))).status).toBe(200);
    const blocked = await staff.as.post(accountsOf(companyId), {
      code: "9102",
      nameEn: "Cap probe",
      type: "expense",
      subType: "operating_expense",
    });
    expect(blocked.status).toBe(403);
    const [assignment] = await h.sql<{ firm_id: string }>(
      `SELECT firm_id FROM firm_staff_assignments WHERE user_id = $1 AND company_id = $2`,
      [staff.user.id, companyId]
    );
    expect(assignment.firm_id).toBe(A.id);

    // The owner can remove one person without ending the practice link.
    const removed = await client.as.delete(
      `/api/companies/${companyId}/firm-staff/${staff.user.id}`
    );
    expect(removed.status, removed.text).toBe(200);
    expect((await staff.as.get(accountsOf(companyId))).status).toBeGreaterThanOrEqual(403);
    expect(
      await h.sql(`SELECT 1 FROM firm_client_links WHERE company_id = $1 AND status = 'active'`, [
        companyId,
      ])
    ).toHaveLength(1);
  });

  it("the database refuses an assignment that names the wrong practice or client", async () => {
    const A = await makeFirm("Constraint");
    const B = await makeFirm("Other");
    const client = await h.createTenant({ name: "ConstraintClient" });
    const { companyId } = await linkClient(A, client);
    const staff = await h.createTenant({ name: "ConstraintStaff" });
    await addToRoster(A, staff, "firm_admin");
    const insert = (firmId: string, userId: string, company: string) =>
      h.sql(
        `INSERT INTO firm_staff_assignments (user_id, company_id, role, firm_id) VALUES ($1, $2, 'accountant', $3)`,
        [userId, company, firmId]
      );
    // Not on B's roster, and B has no link with the client.
    await expect(insert(B.id, staff.user.id, companyId)).rejects.toThrow(/roster|active link/);
    // On A's roster but A has no link with this other company.
    const stray = await h.createTenant({ name: "StrayClient" });
    await expect(insert(A.id, staff.user.id, stray.company.id)).rejects.toThrow(/active link/);
    await insert(A.id, staff.user.id, companyId);
    // One practice at a time per customer.
    await expect(
      h.sql(
        `INSERT INTO firm_client_links (firm_id, company_id, status) VALUES ($1, $2, 'active')`,
        [B.id, companyId]
      )
    ).rejects.toThrow(/uniq_firm_client_links_one_active|duplicate key/);
  });
});

describe("[B1] client transfer", () => {
  it("moves a customer between practices and keeps the books and audit history", async () => {
    const A = await makeFirm("Leaving");
    const B = await makeFirm("Arriving");
    const client = await h.createTenant({ name: "MovingClient" });
    const { companyId } = await linkClient(A, client);
    const staffA = await h.createTenant({ name: "StaffOfA" });
    await addToRoster(A, staffA, "firm_admin");
    await assignAndApprove(A, client, staffA);
    const created = await client.as.post(accountsOf(companyId), {
      code: "9103",
      nameEn: "Kept across transfer",
      type: "expense",
      subType: "operating_expense",
    });
    expect(created.status, created.text).toBeLessThan(300);
    const countRows = async (table: string) =>
      Number(
        (
          await h.sql(`SELECT count(*)::int AS n FROM ${table} WHERE company_id = $1`, [companyId])
        )[0].n
      );
    const accountsBefore = await countRows("accounts");
    const auditBefore = await countRows("audit_logs");
    expect(auditBefore).toBeGreaterThan(0);

    const invite = await B.owner.as.post("/api/firm/client-links", { inviteeEmail: client.email });
    expect(invite.status).toBe(201);
    const plain = await client.as.post(`/api/firm-invitations/${invite.body.link.id}/accept`, {
      companyId,
    });
    expect(plain.status).toBe(409);
    expect(plain.body.code).toBe("COMPANY_ALREADY_LINKED");
    const moved = await client.as.post(`/api/firm-invitations/${invite.body.link.id}/accept`, {
      companyId,
      transfer: true,
    });
    expect(moved.status, moved.text).toBe(200);

    // A is out, B is in, in one step.
    const links = await h.sql<{ firm_id: string; status: string }>(
      `SELECT firm_id, status FROM firm_client_links WHERE company_id = $1`,
      [companyId]
    );
    expect(links.find((l) => l.firm_id === A.id)?.status).toBe("revoked");
    expect(links.find((l) => l.firm_id === B.id)?.status).toBe("active");
    expect((await staffA.as.get(accountsOf(companyId))).status).toBeGreaterThanOrEqual(403);
    const aList = await A.owner.as.get("/api/firm/clients");
    expect(idsOf(aList.body.clients ?? aList.body)).not.toContain(companyId);
    const bList = await B.owner.as.get("/api/firm/clients");
    expect(idsOf(bList.body.clients ?? bList.body)).toContain(companyId);
    expect((await B.owner.as.get(accountsOf(companyId))).status).toBe(200);

    // Books and history stay with the company; the transfer itself is on the trail.
    expect(await countRows("accounts")).toBe(accountsBefore);
    expect(await countRows("audit_logs")).toBeGreaterThan(auditBefore);
    const trail = await h.sql<{ action: string; details: string }>(
      `SELECT action, details FROM audit_logs WHERE company_id = $1 AND action LIKE 'firm_link_%' ORDER BY created_at`,
      [companyId]
    );
    const accept = trail.filter((t) => t.action === "firm_link_accept");
    expect(accept.length).toBeGreaterThanOrEqual(2);
    expect(accept[accept.length - 1].details).toContain(A.id);
  });
});

describe("[B1] Practice quote request", () => {
  const url = "/api/public/practice-quotes";
  async function quote(body: unknown) {
    const csrf = await h.anon.get("/api/csrf-token");
    const cookie = csrf.headers
      .getSetCookie()
      .map((v) => v.split(";")[0])
      .join("; ");
    return h.anon.post(url, body, { headers: { cookie, "x-csrf-token": csrf.body.csrfToken } });
  }
  const valid = (over: Record<string, unknown> = {}) => ({
    requestId: randomUUID(),
    firmName: "Najm Accounting",
    contactName: "Layla Najm",
    email: `layla.${randomUUID().slice(0, 6)}@najm.test`,
    language: "ar",
    filesEstimate: 80,
    seatsEstimate: 6,
    payer: "split",
    coveredEntities: 40,
    migrationScope: "Two years of history from Tally",
    documentAllowance: 5000,
    supportLevel: "priority",
    renewalTerm: "annual",
    ...over,
  });

  it("persists the request, assigns a sales owner and stages a bilingual confirmation without sending", async () => {
    const sales = await h.createTenant({ name: "SalesOwner", isAdmin: true });
    const body = valid();
    const res = await quote(body);
    expect(res.status, res.text).toBe(201);
    expect(res.body.reference).toMatch(/^PQ-[0-9A-F]{10}$/);
    // The reply carries nothing about price, ownership or whether the firm was known.
    expect(Object.keys(res.body).sort()).toEqual(["received", "reference"]);

    const [row] = await h.sql<Record<string, any>>(
      `SELECT * FROM practice_quote_requests WHERE reference = $1`,
      [res.body.reference]
    );
    expect(row).toMatchObject({
      locale: "ar",
      firm_name: "Najm Accounting",
      files_estimate: 80,
      seats_estimate: 6,
      payer: "split",
      covered_entities: 40,
      status: "requested",
    });
    expect(row.sales_owner_user_id).toBeTruthy();
    expect(row.prospect_id).toBeTruthy();
    // Nobody is hand-picked: any NR staff member or platform admin may own it.
    const [owner] = await h.sql<{ is_admin: boolean; firm_role: string | null }>(
      `SELECT is_admin, firm_role FROM users WHERE id = $1`,
      [row.sales_owner_user_id]
    );
    expect(owner.is_admin || owner.firm_role !== null).toBe(true);
    expect(sales.user.id).toBeTruthy();

    const [mail] = await h.sql<Record<string, any>>(`SELECT * FROM email_outbox WHERE id = $1`, [
      row.confirmation_outbox_id,
    ]);
    expect(mail.to_address).toBe(body.email);
    expect(mail.status).not.toBe("sent");
    expect(mail.category).toBe("practice_quote_confirmation");
    expect(mail.subject).toContain("PQ-");
    // Arabic first (the visitor's language), RTL, and English follows.
    expect(mail.html).toContain('dir="rtl"');
    expect(mail.html).toContain('lang="en"');
    expect(mail.html.indexOf('lang="ar"')).toBeLessThan(mail.html.indexOf('lang="en"'));

    // Same requestId: no second row, no second email.
    const again = await quote(body);
    expect(again.status).toBe(201);
    expect(again.body.reference).toBe(res.body.reference);
    expect(
      await h.sql(`SELECT 1 FROM practice_quote_requests WHERE request_key = $1`, [body.requestId])
    ).toHaveLength(1);
  });

  it("refuses a filled honeypot and rate limits the form", async () => {
    const before = Number(
      (await h.sql(`SELECT count(*)::int AS n FROM practice_quote_requests`))[0].n
    );
    const trap = await quote(valid({ website: "http://spam.test" }));
    expect(trap.status).toBe(400);
    expect(
      Number((await h.sql(`SELECT count(*)::int AS n FROM practice_quote_requests`))[0].n)
    ).toBe(before);
    const bad = await quote({ ...valid(), price: 100 });
    expect(bad.status).toBe(400);
    const statuses: number[] = [];
    for (let i = 0; i < 8; i++) statuses.push((await quote(valid())).status);
    expect(statuses).toContain(429);
  });

  it("buying Practice (quote accepted) grants no access to any financial record", async () => {
    const admin = await h.createTenant({ name: "QuoteAdmin", isAdmin: true });
    const firm = await makeFirm("Buyer");
    const outsider = await h.createTenant({ name: "SomeoneElsesClient" });
    // Wait out any rate-limit window from the previous test by going straight to the service.
    const { createPracticeQuoteRequest } = await import("../../server/services/practice/quotes");
    const created = await createPracticeQuoteRequest(
      {
        firmName: "Buyer Practice",
        contactName: "Buyer",
        email: `buyer.${randomUUID().slice(0, 6)}@buyer.test`,
        language: "en",
        payer: "practice",
      } as never,
      randomUUID()
    );
    const list = await admin.as.get("/api/internal/practice-quotes?status=requested");
    expect(list.status, list.text).toBe(200);
    expect(list.body.quotes.map((q: { id: string }) => q.id)).toContain(created.id);
    // Not an admin: no access to the sales queue.
    expect(
      (await firm.owner.as.get("/api/internal/practice-quotes")).status
    ).toBeGreaterThanOrEqual(403);

    const terms = {
      seats: 6,
      files: 80,
      payer: "split",
      supportLevel: "priority",
      renewalTerm: "annual",
    };
    expect(
      (
        await admin.as.post(`/api/internal/practice-quotes/${created.id}/accept`, {
          acceptedByName: "Buyer",
          acceptedByEmail: "buyer@buyer.test",
          acceptedVia: "signed_order_form",
        })
      ).status
    ).toBe(409); // cannot accept before it is quoted
    expect(
      (
        await admin.as.post(`/api/internal/practice-quotes/${created.id}/quote`, {
          ...terms,
          price: 99,
        })
      ).status
    ).toBe(400);
    const quoted = await admin.as.post(`/api/internal/practice-quotes/${created.id}/quote`, terms);
    expect(quoted.status, quoted.text).toBe(200);
    const accepted = await admin.as.post(`/api/internal/practice-quotes/${created.id}/accept`, {
      acceptedByName: "Buyer",
      acceptedByEmail: "buyer@buyer.test",
      acceptedVia: "signed_order_form",
      firmId: firm.id,
    });
    expect(accepted.status, accepted.text).toBe(201);
    expect(accepted.body.engagement.terms).toMatchObject({ seats: 6 });

    // The commercial engagement exists, and no access of any kind came with it.
    expect(
      await h.sql(`SELECT 1 FROM practice_commercial_engagements WHERE firm_id = $1`, [firm.id])
    ).toHaveLength(1);
    expect(
      await h.sql(`SELECT 1 FROM firm_client_links WHERE firm_id = $1`, [firm.id])
    ).toHaveLength(0);
    expect(
      await h.sql(`SELECT 1 FROM firm_company_grants WHERE firm_id = $1`, [firm.id])
    ).toHaveLength(0);
    expect(
      await h.sql(`SELECT 1 FROM firm_staff_assignments WHERE firm_id = $1`, [firm.id])
    ).toHaveLength(0);
    const clients = await firm.owner.as.get("/api/firm/clients");
    expect(idsOf(clients.body.clients ?? clients.body)).toEqual([]);
    expect(
      (await firm.owner.as.get(accountsOf(outsider.company.id))).status
    ).toBeGreaterThanOrEqual(403);
    const trail = await h.sql(
      `SELECT 1 FROM audit_logs WHERE action = 'practice_quote_accept' AND details LIKE '%"grantsClientAccess":false%'`
    );
    expect(trail.length).toBeGreaterThan(0);
  });
});
