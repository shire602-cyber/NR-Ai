/**
 * B1 second review: sweep races a renewal, expired links, MFA for external practices.
 */
import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

process.env.FIRM_EXTERNAL_PRACTICES = "true";

const h = useHarness();

interface Firm {
  id: string;
  owner: Tenant;
}

async function makeFirm(label: string): Promise<Firm> {
  const owner = await h.createTenant({ name: `${label} owner`, emailVerified: true });
  const [firm] = await h.sql<{ id: string }>(
    `INSERT INTO firms (name, slug, status, is_nr) VALUES ($1, $2, 'active', false) RETURNING id`,
    [
      `${label} Practice ${randomBytes(3).toString("hex")}`,
      `${label.toLowerCase()}-${randomBytes(4).toString("hex")}`,
    ]
  );
  await h.sql(`INSERT INTO firm_members (firm_id, user_id, role) VALUES ($1, $2, 'firm_owner')`, [
    firm.id,
    owner.user.id,
  ]);
  return { id: firm.id, owner };
}

async function addToRoster(firm: Firm, person: Tenant, role: string) {
  const res = await firm.owner.as.post("/api/firm/members", { email: person.email, role });
  expect(res.status, res.text).toBe(201);
}

async function linkClient(firm: Firm, client: Tenant, accept: Record<string, unknown> = {}) {
  const sent = await firm.owner.as.post("/api/firm/client-links", { inviteeEmail: client.email });
  expect(sent.status, sent.text).toBe(201);
  const linkId = sent.body.link.id as string;
  const accepted = await client.as.post(`/api/firm-invitations/${linkId}/accept`, {
    companyId: client.company.id,
    ...accept,
  });
  expect(accepted.status, accepted.text).toBe(200);
  return { linkId, companyId: client.company.id };
}

async function assignAndApprove(firm: Firm, client: Tenant, staff: Tenant) {
  const assigned = await firm.owner.as.post(`/api/firm/clients/${client.company.id}/assign-staff`, {
    staffUserId: staff.user.id,
    action: "assign",
  });
  expect(assigned.status, assigned.text).toBe(200);
  const approved = await client.as.post(
    `/api/companies/${client.company.id}/firm-staff-requests/${assigned.body.requestId}/approve`,
    {}
  );
  expect(approved.status, approved.text).toBe(200);
}

const accountsOf = (companyId: string) => `/api/companies/${companyId}/accounts`;

describe("[B1] second review", () => {
  it("the sweep never ends a link the owner renewed after it looked", async () => {
    const A = await makeFirm("Race");
    const client = await h.createTenant({ name: "RaceClient" });
    const endsAt = new Date(Date.now() + 86_400_000).toISOString();
    const { linkId, companyId } = await linkClient(A, client, { endsAt });
    const staff = await h.createTenant({ name: "RaceStaff" });
    await addToRoster(A, staff, "firm_admin");
    await assignAndApprove(A, client, staff);
    await h.sql(
      `UPDATE firm_client_links SET ends_at = now() - interval '1 minute', starts_at = now() - interval '2 days' WHERE id = $1`,
      [linkId]
    );
    // The owner renews between the sweep select and its revoke.
    const patched = await client.as.patch(`/api/companies/${companyId}/firm-links/${linkId}`, {
      endsAt: new Date(Date.now() + 30 * 86_400_000).toISOString(),
    });
    expect(patched.status, patched.text).toBe(200);
    const { revokeCompanyAccess } = await import("../../server/services/firm/scope");
    const out = await revokeCompanyAccess({
      firmId: A.id,
      isNr: false,
      companyId,
      disconnect: {
        linkId,
        actorId: null,
        reason: "Access window ended",
        authority: "link_expired",
      },
    });
    expect(out.removedMemberships).toBe(0);
    const [link] = await h.sql<{ status: string }>(
      `SELECT status FROM firm_client_links WHERE id = $1`,
      [linkId]
    );
    expect(link.status).toBe("active");
    expect((await staff.as.get(accountsOf(companyId))).status).toBe(200);
    expect(
      await h.sql(`SELECT 1 FROM firm_staff_assignments WHERE user_id = $1`, [staff.user.id])
    ).toHaveLength(1);
    expect(
      await h.sql(`SELECT 1 FROM firm_company_grants WHERE user_id = $1`, [staff.user.id])
    ).toHaveLength(1);
  });

  it("an expired link with no recorded acceptor is still ended, with no revoker recorded", async () => {
    const A = await makeFirm("NoActor");
    const client = await h.createTenant({ name: "NoActorClient" });
    const { linkId, companyId } = await linkClient(A, client, {
      endsAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    await h.sql(
      `UPDATE firm_client_links SET accepted_by = NULL, starts_at = now() - interval '2 days', ends_at = now() - interval '1 minute' WHERE id = $1`,
      [linkId]
    );
    const { sweepExpiredLinks } = await import("../../server/services/firm/link-expiry");
    expect(await sweepExpiredLinks()).toBeGreaterThanOrEqual(1);
    const [link] = await h.sql<{ status: string; revoked_by: string | null }>(
      `SELECT status, revoked_by FROM firm_client_links WHERE id = $1`,
      [linkId]
    );
    expect(link).toEqual({ status: "revoked", revoked_by: null });
    // A new practice can now take the customer.
    const B = await makeFirm("NoActorNext");
    await linkClient(B, client);
    expect(companyId).toBeTruthy();
  });

  it("expired practice staff are 404 on owner routes, are not seen as assigned, and read capped roles", async () => {
    const A = await makeFirm("Expired");
    const client = await h.createTenant({ name: "ExpiredClient" });
    const { linkId, companyId } = await linkClient(A, client, {
      accessLevel: "view",
      endsAt: new Date(Date.now() + 86_400_000).toISOString(),
    });
    const staff = await h.createTenant({ name: "ExpiredStaff" });
    await addToRoster(A, staff, "firm_admin");
    await assignAndApprove(A, client, staff);
    await h.sql(
      `UPDATE company_users SET role = 'accountant' WHERE company_id = $1 AND user_id = $2`,
      [companyId, staff.user.id]
    );
    const { resolveCloseActor } = await import("../../server/services/period-lock.service");
    expect((await resolveCloseActor(companyId, { id: staff.user.id })).companyRole).toBe("viewer");
    await h.sql(
      `UPDATE firm_client_links SET starts_at = now() - interval '2 days', ends_at = now() - interval '1 minute' WHERE id = $1`,
      [linkId]
    );
    expect((await resolveCloseActor(companyId, { id: staff.user.id })).companyRole).toBeNull();
    expect((await staff.as.get(`/api/companies/${companyId}/firm-staff-requests`)).status).toBe(
      404
    );
    // An assignment row without a practice never makes a client visible to external staff.
    await h.sql(`UPDATE firm_client_links SET ends_at = NULL WHERE id = $1`, [linkId]);
    await h.sql(`UPDATE firm_staff_assignments SET firm_id = NULL WHERE user_id = $1`, [
      staff.user.id,
    ]);
    const list = await staff.as.get("/api/firm/clients");
    expect(list.status).toBe(200);
    const rows = (list.body.clients ?? list.body) as Array<{ id: string }>;
    expect(rows.map((r) => r.id)).not.toContain(companyId);
  });

  it("external practice staff are held to company MFA on firm routes, for the selected practice", async () => {
    const A = await makeFirm("MfaA");
    const B = await makeFirm("MfaB");
    const clientB = await h.createTenant({ name: "MfaClientB" });
    const { companyId } = await linkClient(B, clientB);
    const staff = await h.createTenant({ name: "MfaPreparer", emailVerified: true });
    await addToRoster(A, staff, "preparer");
    const invite = await B.owner.as.post("/api/firm/member-invitations", {
      email: staff.email,
      role: "preparer",
    });
    expect(invite.status, invite.text).toBe(201);
    const joined = await staff.as.post(
      `/api/firm-member-invitations/${invite.body.invitation.id}/accept`,
      {}
    );
    expect(joined.status, joined.text).toBe(200);
    await assignAndApprove(B, clientB, staff);
    const { setCompanyMfaPolicy } = await import("../../server/services/security/policy");
    await setCompanyMfaPolicy(companyId, "all", clientB.user.id);
    const inB = { headers: { "x-firm-id": B.id } };
    const calls = [
      await staff.as.get(
        `/api/firm/clients/${companyId}/filing-pack?filingType=vat201&periodStart=2026-01-01&periodEnd=2026-03-31`,
        inB
      ),
      await staff.as.get(`/api/firm/clients/${companyId}/filings`, inB),
      await staff.as.post(`/api/firm/clients/${companyId}/bill-wip`, {}, inB),
    ];
    for (const res of calls) {
      expect(res.status, res.text).toBe(403);
      expect(res.body.code).toBe("MFA_ENROLLMENT_REQUIRED");
    }
    // With the other practice selected the client is not theirs: no MFA question, just not found.
    const inA = await staff.as.get(`/api/firm/clients/${companyId}/filings`, {
      headers: { "x-firm-id": A.id },
    });
    expect(inA.status).toBe(404);
  });
});
