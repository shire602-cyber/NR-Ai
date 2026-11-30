/**
 * B1 review fixes: NR staff ignore X-Firm-Id, the link level caps every role write, links past
 * their window drop out of background readers and are swept, owner routes hide foreign companies,
 * roster invitations need a verified email.
 */
import { randomBytes, randomUUID } from "node:crypto";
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

describe("[B1] review fixes", () => {
  for (const flag of ["false", "true"]) {
    it(`X-Firm-Id never changes NR staff authority or MFA scope (external practices ${flag})`, async () => {
      process.env.FIRM_EXTERNAL_PRACTICES = flag;
      try {
        const owner = await h.createTenant({ name: `NrMfa${flag}`, firmRole: "firm_owner" });
        const created = await owner.as.post("/api/firm/clients", { name: `Hint MFA ${flag}` });
        expect(created.status, created.text).toBe(201);
        const companyId = created.body.id as string;
        const { setCompanyMfaPolicy } = await import("../../server/services/security/policy");
        await setCompanyMfaPolicy(companyId, "all", owner.user.id);
        const external = await makeFirm(`Hint${flag}`);
        const variants: Array<Record<string, string>> = [
          {},
          { "x-firm-id": external.id },
          { "x-firm-id": randomUUID() },
        ];
        const baseline = (await owner.as.get("/api/firm/clients")).status;
        for (const headers of variants) {
          const res = await owner.as.get(accountsOf(companyId), { headers });
          expect(res.status, JSON.stringify(headers)).toBe(403);
          expect(res.body.code).toBe("MFA_ENROLLMENT_REQUIRED");
          const list = await owner.as.get("/api/firm/clients", { headers });
          expect(list.status, JSON.stringify(headers)).toBe(baseline);
        }
      } finally {
        process.env.FIRM_EXTERNAL_PRACTICES = "true";
      }
    });
  }

  it("a firm role change, even to the same role, never lifts staff above the link level", async () => {
    const A = await makeFirm("Cap");
    const client = await h.createTenant({ name: "CapClient" });
    const { companyId } = await linkClient(A, client, { accessLevel: "view" });
    const staff = await h.createTenant({ name: "CapStaff" });
    await addToRoster(A, staff, "firm_admin");
    await assignAndApprove(A, client, staff);
    const probe = (code: string) =>
      staff.as.post(accountsOf(companyId), {
        code,
        nameEn: `Cap ${code}`,
        type: "expense",
        subType: "operating_expense",
      });
    const roleOf = async () =>
      (
        await h.sql<{ role: string }>(
          `SELECT role FROM company_users WHERE company_id = $1 AND user_id = $2`,
          [companyId, staff.user.id]
        )
      )[0].role;
    expect((await probe("9201")).status).toBe(403);
    let n = 9202;
    for (const role of ["firm_admin", "reviewer", "firm_admin"]) {
      const patched = await A.owner.as.patch(`/api/firm/members/${staff.user.id}`, { role });
      expect(patched.status, patched.text).toBe(200);
      expect(await roleOf()).toBe("viewer");
      expect((await probe(String(n++))).status).toBe(403);
    }
    // A stored role written by any other path is capped when it is read.
    await h.sql(
      `UPDATE company_users SET role = 'accountant' WHERE company_id = $1 AND user_id = $2`,
      [companyId, staff.user.id]
    );
    expect((await staff.as.get(accountsOf(companyId))).status).toBe(200);
    expect((await probe(String(n++))).status).toBe(403);
  });

  it("a link past its end date drops staff from background readers and the sweep ends it like a revoke", async () => {
    const A = await makeFirm("Expiring");
    const client = await h.createTenant({ name: "ExpiringClient" });
    const endsAt = new Date(Date.now() + 86_400_000).toISOString();
    const { linkId, companyId } = await linkClient(A, client, { endsAt });
    const staff = await h.createTenant({ name: "ExpiringStaff" });
    const waiting = await h.createTenant({ name: "ExpiringWaiting" });
    await addToRoster(A, staff, "firm_admin");
    await addToRoster(A, waiting, "firm_admin");
    await assignAndApprove(A, client, staff);
    const pending = await A.owner.as.post(`/api/firm/clients/${companyId}/assign-staff`, {
      staffUserId: waiting.user.id,
      action: "assign",
    });
    expect(pending.body.status).toBe("pending_owner_approval");
    await h.sql(
      `INSERT INTO company_report_delivery_subscriptions (company_id, subscription_id, enabled, created_by)
       VALUES ($1, 'b1-sub', true, $2)`,
      [companyId, staff.user.id]
    );

    const { resolveDeliveryRecipients } =
      await import("../../server/services/report-render/delivery");
    const { notify } = await import("../../server/services/notification-engine.service");
    const recipients = () =>
      resolveDeliveryRecipients(companyId, { persona: "accountant", recipients: "" } as never);
    const notified = async () =>
      (
        await notify({
          companyId,
          type: "invoice.issued",
          entityId: randomUUID(),
          title: "t",
          message: "m",
        })
      ).map((r) => r.userId);
    expect(await recipients()).toContain(staff.email.toLowerCase());
    expect(await notified()).toContain(staff.user.id);

    // The window closes; nobody revokes anything.
    await h.sql(
      `UPDATE firm_client_links SET starts_at = now() - interval '2 days',
         ends_at = now() - interval '1 minute' WHERE id = $1`,
      [linkId]
    );
    const after = await recipients();
    expect(after).not.toContain(staff.email.toLowerCase());
    expect(after).toContain(client.email.toLowerCase());
    const noticed = await notified();
    expect(noticed).not.toContain(staff.user.id);
    expect(noticed).toContain(client.user.id);

    const { sweepExpiredLinks } = await import("../../server/services/firm/link-expiry");
    expect(await sweepExpiredLinks()).toBeGreaterThanOrEqual(1);
    const [link] = await h.sql<{ status: string }>(
      `SELECT status FROM firm_client_links WHERE id = $1`,
      [linkId]
    );
    expect(link.status).toBe("revoked");
    const left = async (table: string) =>
      (
        await h.sql(`SELECT 1 FROM ${table} WHERE company_id = $1 AND user_id = $2`, [
          companyId,
          staff.user.id,
        ])
      ).length;
    expect(await left("company_users")).toBe(0);
    expect(await left("firm_staff_assignments")).toBe(0);
    expect(await left("firm_company_grants")).toBe(0);
    const [sub] = await h.sql<{ enabled: boolean }>(
      `SELECT enabled FROM company_report_delivery_subscriptions WHERE company_id = $1`,
      [companyId]
    );
    expect(sub.enabled).toBe(false);
    const [request] = await h.sql<{ status: string }>(
      `SELECT status FROM firm_staff_access_requests WHERE id = $1`,
      [pending.body.requestId]
    );
    expect(request.status).toBe("cancelled");
    expect((await client.as.get(accountsOf(companyId))).status).toBe(200);
    expect(await sweepExpiredLinks()).toBe(0);
  });

  it("an approval for someone who left the roster is cancelled and stays cancelled", async () => {
    const A = await makeFirm("Leaver");
    const client = await h.createTenant({ name: "LeaverClient" });
    const { companyId } = await linkClient(A, client);
    const staff = await h.createTenant({ name: "LeaverStaff" });
    await addToRoster(A, staff, "firm_admin");
    const pending = await A.owner.as.post(`/api/firm/clients/${companyId}/assign-staff`, {
      staffUserId: staff.user.id,
      action: "assign",
    });
    await h.sql(`DELETE FROM firm_members WHERE user_id = $1`, [staff.user.id]);
    const res = await client.as.post(
      `/api/companies/${companyId}/firm-staff-requests/${pending.body.requestId}/approve`,
      {}
    );
    expect(res.status).toBe(409);
    const [row] = await h.sql<{ status: string }>(
      `SELECT status FROM firm_staff_access_requests WHERE id = $1`,
      [pending.body.requestId]
    );
    expect(row.status).toBe("cancelled");
    expect(
      await h.sql(`SELECT 1 FROM firm_staff_assignments WHERE user_id = $1`, [staff.user.id])
    ).toHaveLength(0);
  });

  it("the owner routes answer 404 for a company of another tenant", async () => {
    const A = await makeFirm("Tenancy");
    const client = await h.createTenant({ name: "TenancyClient" });
    const { linkId, companyId } = await linkClient(A, client);
    const stranger = await h.createTenant({ name: "Stranger" });
    const id = randomUUID();
    const calls = [
      await stranger.as.get(`/api/companies/${companyId}/firm-staff-requests`),
      await stranger.as.post(`/api/companies/${companyId}/firm-staff-requests/${id}/approve`, {}),
      await stranger.as.post(`/api/companies/${companyId}/firm-staff-requests/${id}/reject`, {}),
      await stranger.as.delete(`/api/companies/${companyId}/firm-staff/${stranger.user.id}`),
      await stranger.as.patch(`/api/companies/${companyId}/firm-links/${linkId}`, {
        accessLevel: "view",
      }),
    ];
    for (const res of calls) expect(res.status, res.text).toBe(404);
    const [link] = await h.sql<{ access_level: string }>(
      `SELECT access_level FROM firm_client_links WHERE id = $1`,
      [linkId]
    );
    expect(link.access_level).toBe("full");
  });

  it("a roster invitation needs a verified email and never edits an existing member", async () => {
    const A = await makeFirm("Verified");
    const unverified = await h.createTenant({ name: "Unverified" });
    const sent = await A.owner.as.post("/api/firm/member-invitations", {
      email: unverified.email,
      role: "viewer",
    });
    const invitation = sent.body.invitation.id as string;
    const refused = await unverified.as.post(
      `/api/firm-member-invitations/${invitation}/accept`,
      {}
    );
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe("EMAIL_NOT_VERIFIED");
    await h.sql(`UPDATE users SET email_verified = true WHERE id = $1`, [unverified.user.id]);
    expect(
      (await unverified.as.post(`/api/firm-member-invitations/${invitation}/accept`, {})).status
    ).toBe(200);

    const member = await h.createTenant({ name: "AlreadyIn", emailVerified: true });
    await addToRoster(A, member, "firm_admin");
    const again = await A.owner.as.post("/api/firm/member-invitations", {
      email: member.email,
      role: "viewer",
    });
    const clash = await member.as.post(
      `/api/firm-member-invitations/${again.body.invitation.id}/accept`,
      {}
    );
    expect(clash.status).toBe(409);
    const [row] = await h.sql<{ role: string }>(
      `SELECT role FROM firm_members WHERE user_id = $1`,
      [member.user.id]
    );
    expect(row.role).toBe("firm_admin");
  });
});
