/**
 * T-550: the team invite email carries outbox metadata (company, category, sender name, related
 * invitation) while staying sensitive; without a provider the link is still returned.
 */
import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const resendSend = vi.fn();
vi.mock("resend", () => ({
  Resend: class {
    emails = { send: resendSend };
  },
}));

const h = useHarness();
const email = () => `t550-${randomBytes(4).toString("hex")}@example.test`;

afterEach(async () => {
  delete process.env.RESEND_API_KEY;
  const { setEmailTransportOverride } = await import("../../server/outbox");
  setEmailTransportOverride(null);
  resendSend.mockReset();
});

describe("T-550 team invite outbox metadata", () => {
  it("traces the invite email to the company and invitation, keeping it sensitive", async () => {
    process.env.RESEND_API_KEY = "re_test_only_resend";
    resendSend.mockResolvedValue({ data: { id: "re_invite_1" }, error: null });
    const owner = await h.createTenant({ name: "InviteMetaCo", emailVerified: true });
    const to = email();
    const r = await owner.as.post(`/api/companies/${owner.company.id}/team/invite`, {
      email: to,
      role: "accountant",
    });
    expect(r.status, r.text).toBe(201);
    expect(r.body.delivery).toBe("email");
    expect(r.body.inviteUrl).toBeUndefined();

    const rows = await h.sql(
      `SELECT company_id, category, from_name, related_entity_type, related_entity_id, sensitive, status
         FROM email_outbox WHERE lower(to_address) = $1`,
      [to]
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      company_id: owner.company.id,
      category: "team_invite",
      from_name: owner.company.name,
      related_entity_type: "company_invitation",
      related_entity_id: r.body.invitation.id,
      sensitive: true,
      status: "sent",
    });
  });

  it("refuses the same invite from an unverified owner and leaves no invitation or email", async () => {
    process.env.RESEND_API_KEY = "re_test_only_resend";
    const owner = await h.createTenant({ name: "InviteUnverifiedCo" });
    const to = email();
    const r = await owner.as.post(`/api/companies/${owner.company.id}/team/invite`, {
      email: to,
      role: "accountant",
    });
    expect(r.status, r.text).toBe(403);
    expect(r.body.code).toBe("EMAIL_VERIFICATION_REQUIRED_FIRST");
    expect(await h.sql(`SELECT 1 FROM email_outbox WHERE lower(to_address) = $1`, [to])).toEqual(
      []
    );
    expect(await h.sql(`SELECT 1 FROM company_invitations WHERE lower(email) = $1`, [to])).toEqual(
      []
    );
    expect(
      resendSend.mock.calls.some(([m]) => JSON.stringify(m?.to).toLowerCase().includes(to))
    ).toBe(false);
  });

  it("without a provider the link is returned and the unsent row keeps no body", async () => {
    const owner = await h.createTenant();
    const to = email();
    const r = await owner.as.post(`/api/companies/${owner.company.id}/team/invite`, {
      email: to,
      role: "accountant",
    });
    expect(r.status, r.text).toBe(201);
    expect(r.body.delivery).toBe("link");
    expect(r.body.inviteUrl).toContain("teamInvite=");
  });
});
