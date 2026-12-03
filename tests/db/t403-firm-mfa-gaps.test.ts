import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

async function setup(label: string) {
  const owner = await h.createTenant({ name: `T403 ${label} Owner`, firmRole: "firm_owner" });
  const client = await owner.as.post("/api/firm/clients", { name: `T403 ${label} Client` });
  expect(client.status, client.text).toBe(201);
  const { setCompanyMfaPolicy } = await import("../../server/services/security/policy");
  return { owner, clientId: client.body.id as string, setCompanyMfaPolicy };
}

async function assign(owner: Tenant, actor: Tenant, companyId: string) {
  const res = await owner.as.post(`/api/firm/clients/${companyId}/assign-staff`, {
    staffUserId: actor.user.id,
    action: "assign",
  });
  expect(res.status, res.text).toBe(200);
}

describe("T-403 firm MFA read gaps", () => {
  it("applies the company policy to a direct-member company on named email-intake reads", async () => {
    const { setCompanyMfaPolicy } = await setup("Direct");
    const actor = await h.createTenant({ name: "T403 Direct Admin", firmRole: "firm_admin" });
    // The actor's own tenant company is a direct company_users membership, not a firm client.
    await setCompanyMfaPolicy(actor.company.id, "all", actor.user.id);
    const paths = [
      `/api/firm/email-intake/messages/${actor.company.id}`,
      `/api/firm/email-intake/completeness/${actor.company.id}`,
    ];
    for (const path of paths) {
      const res = await actor.as.get(path);
      expect(res.status, `${path} ${res.text}`).toBe(403);
      expect(res.body.code).toBe("MFA_ENROLLMENT_REQUIRED");
    }
    await h.sql("UPDATE users SET mfa_enabled = true WHERE id = $1", [actor.user.id]);
    const ok = await actor.as.get(paths[0]);
    expect(ok.status, ok.text).toBe(200);
  });

  it("gates the client-naming firm lists behind MFA for the clients in scope", async () => {
    const { owner, clientId, setCompanyMfaPolicy } = await setup("Lists");
    const actor = await h.createTenant({ name: "T403 Lists Admin", firmRole: "firm_admin" });
    await assign(owner, actor, clientId);
    await setCompanyMfaPolicy(clientId, "all", owner.user.id);
    const paths = [
      "/api/firm/client-links",
      "/api/firm/pipeline",
      "/api/firm/pipeline/leads",
      "/api/firm/email-intake/sources",
      "/api/firm/staff-requests",
    ];
    for (const path of paths) {
      const res = await actor.as.get(path);
      expect(res.status, `${path} ${res.text}`).toBe(403);
      expect(res.body.code, path).toBe("MFA_ENROLLMENT_REQUIRED");
    }

    // Control: a firm user whose clients carry no policy reads the same routes.
    const open = await setup("ListsOpen");
    const control = await h.createTenant({ name: "T403 Open Admin", firmRole: "firm_admin" });
    await assign(open.owner, control, open.clientId);
    for (const path of paths) {
      const res = await control.as.get(path);
      expect(res.status, `${path} ${res.text}`).toBe(200);
    }

    // Once enrolled, the protected user reads them too.
    await h.sql("UPDATE users SET mfa_enabled = true WHERE id = $1", [actor.user.id]);
    for (const path of paths) {
      const res = await actor.as.get(path);
      expect(res.status, `${path} ${res.text}`).toBe(200);
    }
  });
});
