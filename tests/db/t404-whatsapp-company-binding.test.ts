/**
 * T-404: the legacy WhatsApp handlers bind to the company the caller names
 * (access-checked), not to the caller's first company.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const BASE = "/api/integrations/whatsapp";

async function setup() {
  // The firm owner's own company (A) is created first, so it is the "first company".
  const firm = await h.createTenant({ firmRole: "firm_owner" });
  const client = await h.createTenant({ name: "Linked client B" });
  const invite = await firm.as.post("/api/firm/client-links", { inviteeEmail: client.email });
  expect(invite.status, invite.text).toBe(201);
  const accepted = await client.as.post(`/api/firm-invitations/${invite.body.link.id}/accept`, {
    companyId: client.company.id,
  });
  expect(accepted.status, accepted.text).toBe(200);
  const stranger = await h.createTenant({ name: "Unlinked C" });
  return { firm, A: firm.company.id, B: client.company.id, C: stranger.company.id };
}

const rows = (companyId: string) =>
  h.sql<{ company_id: string }>(`SELECT company_id FROM whatsapp_messages WHERE company_id = $1`, [
    companyId,
  ]);

describe("T-404 WhatsApp company binding", () => {
  it("log-message stores the named linked company; unlinked is 404; no companyId still works", async () => {
    const { firm, A, B, C } = await setup();

    const toB = await firm.as.post(`${BASE}/log-message`, {
      to: "+971500000001",
      message: "hello B",
      companyId: B,
    });
    expect(toB.status, toB.text).toBe(200);
    expect(await rows(B)).toHaveLength(1);
    expect(await rows(A)).toHaveLength(0);

    const toC = await firm.as.post(`${BASE}/log-message`, {
      to: "+971500000002",
      message: "hello C",
      companyId: C,
    });
    expect(toC.status).toBe(404);
    expect(await rows(C)).toHaveLength(0);

    const fallback = await firm.as.post(`${BASE}/log-message`, {
      to: "+971500000003",
      message: "no company",
    });
    expect(fallback.status, fallback.text).toBe(200);
    expect(await rows(A)).toHaveLength(1);
  });

  it("messages list and status update are scoped to the resolved company", async () => {
    const { firm, A, B, C } = await setup();
    const logged = await firm.as.post(`${BASE}/log-message`, {
      to: "+971500000004",
      message: "b msg",
      companyId: B,
    });
    expect(logged.status, logged.text).toBe(200);
    const id = logged.body.id as string;

    const listB = await firm.as.get(`${BASE}/messages?companyId=${B}`);
    expect(listB.status, listB.text).toBe(200);
    expect(listB.body.map((m: { id: string }) => m.id)).toContain(id);
    const listC = await firm.as.get(`${BASE}/messages?companyId=${C}`);
    expect(listC.status).toBe(404);

    // The message belongs to B: updating it as company A is a 404, as B succeeds.
    const wrong = await firm.as.patch(`${BASE}/messages/${id}/status`, {
      status: "failed",
      companyId: A,
    });
    expect(wrong.status).toBe(404);
    const right = await firm.as.patch(`${BASE}/messages/${id}/status`, {
      status: "failed",
      companyId: B,
    });
    expect(right.status, right.text).toBe(200);
  });

  it("save-rules and rules bind to the named company", async () => {
    const { firm, A, B, C } = await setup();
    const saved = await firm.as.post(`${BASE}/save-rules`, {
      rules: [{ id: "r1" }],
      companyId: B,
    });
    expect(saved.status, saved.text).toBe(200);
    const keys = await h.sql<{ key: string }>(
      `SELECT key FROM admin_settings WHERE key LIKE 'whatsapp.rules.%'`
    );
    expect(keys.map((k) => k.key)).toEqual([`whatsapp.rules.${B}`]);

    const got = await firm.as.get(`${BASE}/rules?companyId=${B}`);
    expect(got.body.rules).toEqual([{ id: "r1" }]);
    expect((await firm.as.get(`${BASE}/rules`)).body.rules).toEqual([]); // fallback = A
    expect((await firm.as.get(`${BASE}/rules?companyId=${C}`)).status).toBe(404);
    const toC = await firm.as.post(`${BASE}/save-rules`, { rules: [], companyId: C });
    expect(toC.status).toBe(404);
    void A;
  });
});
