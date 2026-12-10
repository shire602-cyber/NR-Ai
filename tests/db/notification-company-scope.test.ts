import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function setupMultiCompanyUser() {
  const alphaTenant = await h.createTenant({ name: "Alpha Books" });
  const echoOwner = await h.createSecondTenant({ name: "Echo Books" });
  const [echoMembership] = await h.sql<{ id: string }>(
    `INSERT INTO company_users (company_id, user_id, role)
     VALUES ($1, $2, 'accountant') RETURNING id`,
    [echoOwner.company.id, alphaTenant.user.id]
  );
  const [alphaNotice, echoNotice, accountNotice] = await h.sql<{ id: string }>(
    `INSERT INTO notifications (user_id, company_id, type, title, message)
     VALUES ($1, $2, 'system', 'Alpha notice', 'Alpha detail'),
            ($1, $3, 'system', 'Echo notice', 'Echo detail'),
            ($1, NULL, 'system', 'Account notice', 'Account detail')
     RETURNING id`,
    [alphaTenant.user.id, alphaTenant.company.id, echoOwner.company.id]
  );
  return {
    actor: alphaTenant,
    alpha: alphaTenant.company,
    echoOwner,
    echo: echoOwner.company,
    echoMembership,
    alphaNotice,
    echoNotice,
    accountNotice,
  };
}

describe("Notification company scoping", () => {
  it("scopes GET /api/notifications and unreadCount to the requested company plus account-level notices", async () => {
    const { actor, alpha, alphaNotice, echoNotice, accountNotice } = await setupMultiCompanyUser();

    const res = await actor.as.get(`/api/notifications?companyId=${alpha.id}`);
    expect(res.status, res.text).toBe(200);
    expect(res.body.unreadCount).toBe(2);
    expect(res.body.notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: alphaNotice.id,
          companyId: alpha.id,
          companyName: alpha.name,
        }),
        expect.objectContaining({ id: accountNotice.id, companyId: null, companyName: null }),
      ])
    );
    expect(res.body.notifications).not.toContainEqual(
      expect.objectContaining({ id: echoNotice.id })
    );
    expect(res.body.notifications).toHaveLength(2);
  });

  it("includes account-level notices under every reachable company", async () => {
    const { actor, alpha, echo, alphaNotice, echoNotice, accountNotice } =
      await setupMultiCompanyUser();

    const alphaRes = await actor.as.get(`/api/notifications?companyId=${alpha.id}`);
    expect(alphaRes.status, alphaRes.text).toBe(200);
    expect(alphaRes.body.notifications.map((n: { id: string }) => n.id)).toEqual(
      expect.arrayContaining([alphaNotice.id, accountNotice.id])
    );

    const echoRes = await actor.as.get(`/api/notifications?companyId=${echo.id}`);
    expect(echoRes.status, echoRes.text).toBe(200);
    expect(echoRes.body.unreadCount).toBe(2);
    expect(echoRes.body.notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: echoNotice.id, companyId: echo.id, companyName: echo.name }),
        expect.objectContaining({ id: accountNotice.id, companyId: null, companyName: null }),
      ])
    );
    expect(echoRes.body.notifications).not.toContainEqual(
      expect.objectContaining({ id: alphaNotice.id })
    );
    expect(echoRes.body.notifications).toHaveLength(2);
  });

  it("returns all visible notifications with companyName when GET /api/notifications is unscoped", async () => {
    const { actor, alpha, echo, alphaNotice, echoNotice, accountNotice } =
      await setupMultiCompanyUser();

    const res = await actor.as.get("/api/notifications");
    expect(res.status, res.text).toBe(200);
    expect(res.body.unreadCount).toBe(3);
    expect(res.body.notifications).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: alphaNotice.id, companyName: alpha.name }),
        expect.objectContaining({ id: echoNotice.id, companyName: echo.name }),
        expect.objectContaining({ id: accountNotice.id, companyName: null }),
      ])
    );
    expect(res.body.notifications).toHaveLength(3);
  });

  it("marks only the scoped company and account-level rows read on POST /api/notifications/read-all", async () => {
    const { actor, alpha, echo, alphaNotice, echoNotice, accountNotice } =
      await setupMultiCompanyUser();

    const markAll = await actor.as.post(`/api/notifications/read-all?companyId=${alpha.id}`);
    expect(markAll.status, markAll.text).toBe(200);

    const rows = await h.sql<{ id: string; is_read: boolean }>(
      `SELECT id, is_read FROM notifications WHERE id = ANY($1::uuid[])`,
      [[alphaNotice.id, echoNotice.id, accountNotice.id]]
    );
    const byId = new Map(rows.map((r) => [r.id, r.is_read]));
    expect(byId.get(alphaNotice.id)).toBe(true);
    expect(byId.get(accountNotice.id)).toBe(true);
    expect(byId.get(echoNotice.id)).toBe(false);

    const alphaAfter = await actor.as.get(`/api/notifications?companyId=${alpha.id}`);
    expect(alphaAfter.status, alphaAfter.text).toBe(200);
    expect(alphaAfter.body.unreadCount).toBe(0);

    const echoAfter = await actor.as.get(`/api/notifications?companyId=${echo.id}`);
    expect(echoAfter.status, echoAfter.text).toBe(200);
    expect(echoAfter.body.unreadCount).toBe(1);
  });

  it("returns 404 for an unreachable company and 400 for a malformed companyId", async () => {
    const { actor, alphaNotice, echoNotice, accountNotice } = await setupMultiCompanyUser();
    const stranger = await h.createSecondTenant({ name: "Stranger Books" });

    const forbiddenGet = await actor.as.get(`/api/notifications?companyId=${stranger.company.id}`);
    expect(forbiddenGet.status, forbiddenGet.text).toBe(404);

    const forbiddenPost = await actor.as.post(
      `/api/notifications/read-all?companyId=${stranger.company.id}`
    );
    expect(forbiddenPost.status, forbiddenPost.text).toBe(404);

    const malformedGet = await actor.as.get("/api/notifications?companyId=not-a-guid");
    expect(malformedGet.status, malformedGet.text).toBe(400);

    const malformedPost = await actor.as.post("/api/notifications/read-all?companyId=not-a-guid");
    expect(malformedPost.status, malformedPost.text).toBe(400);

    const rows = await h.sql<{ id: string; is_read: boolean }>(
      `SELECT id, is_read FROM notifications WHERE id = ANY($1::uuid[])`,
      [[alphaNotice.id, echoNotice.id, accountNotice.id]]
    );
    expect(rows.every((r) => r.is_read === false)).toBe(true);
  });

  it("returns 404 for a scoped company request after membership is revoked", async () => {
    const { actor, echoOwner, echo, echoMembership } = await setupMultiCompanyUser();

    const removed = await echoOwner.as.delete(
      `/api/companies/${echo.id}/team/${echoMembership.id}`
    );
    expect(removed.status, removed.text).toBe(204);

    const scopedGet = await actor.as.get(`/api/notifications?companyId=${echo.id}`);
    expect(scopedGet.status, scopedGet.text).toBe(404);

    const scopedPost = await actor.as.post(`/api/notifications/read-all?companyId=${echo.id}`);
    expect(scopedPost.status, scopedPost.text).toBe(404);
  });
});
