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

  it("returns otherCompaniesUnread on scoped GET, 0 on unscoped GET, and never counts account-level rows as other", async () => {
    const { actor, alpha, echo } = await setupMultiCompanyUser();
    // Add a second unread row and a read row for Echo so we verify unread-only counting.
    await h.sql(
      `INSERT INTO notifications (user_id, company_id, type, title, message, is_read)
       VALUES ($1, $2, 'system', 'Echo second unread', 'Detail', false),
              ($1, $2, 'system', 'Echo already read', 'Detail', true)`,
      [actor.user.id, echo.id]
    );

    const alphaRes = await actor.as.get(`/api/notifications?companyId=${alpha.id}`);
    expect(alphaRes.status, alphaRes.text).toBe(200);
    expect(alphaRes.body.unreadCount).toBe(2);
    expect(alphaRes.body.otherCompaniesUnread).toBe(2);

    const echoRes = await actor.as.get(`/api/notifications?companyId=${echo.id}`);
    expect(echoRes.status, echoRes.text).toBe(200);
    expect(echoRes.body.unreadCount).toBe(3);
    expect(echoRes.body.otherCompaniesUnread).toBe(1);

    const allRes = await actor.as.get("/api/notifications");
    expect(allRes.status, allRes.text).toBe(200);
    expect(allRes.body.unreadCount).toBe(4);
    expect(allRes.body.otherCompaniesUnread).toBe(0);

    // Marking Alpha + account-level rows read leaves Echo's unread rows intact and counted as other.
    const markAlpha = await actor.as.post(`/api/notifications/read-all?companyId=${alpha.id}`);
    expect(markAlpha.status, markAlpha.text).toBe(200);

    const alphaAfter = await actor.as.get(`/api/notifications?companyId=${alpha.id}`);
    expect(alphaAfter.status, alphaAfter.text).toBe(200);
    expect(alphaAfter.body.unreadCount).toBe(0);
    expect(alphaAfter.body.otherCompaniesUnread).toBe(2);

    const echoAfter = await actor.as.get(`/api/notifications?companyId=${echo.id}`);
    expect(echoAfter.status, echoAfter.text).toBe(200);
    expect(echoAfter.body.unreadCount).toBe(2);
    expect(echoAfter.body.otherCompaniesUnread).toBe(0);
  });

  it("answers 403 PORTAL_SCOPE to a client_portal user on the notification list", async () => {
    const portal = await h.createTenant({
      name: "Portal Client Co",
      userType: "client_portal",
    });
    const [companyNotice, accountNotice] = await h.sql<{ id: string }>(
      `INSERT INTO notifications (user_id, company_id, type, title, message)
       VALUES ($1, $2, 'system', 'Company notice', 'Should stay hidden'),
              ($1, NULL, 'system', 'Portal account notice', 'Visible account row')
       RETURNING id`,
      [portal.user.id, portal.company.id]
    );

    // The portal guard closes every non-portal route to client_portal accounts before the
    // notification rules run, so both the scoped and the unscoped list answer 403 PORTAL_SCOPE.
    const scopedRes = await portal.as.get(`/api/notifications?companyId=${portal.company.id}`);
    expect(scopedRes.status, scopedRes.text).toBe(403);
    expect(scopedRes.body.code).toBe("PORTAL_SCOPE");

    const unscopedRes = await portal.as.get("/api/notifications");
    expect(unscopedRes.status, unscopedRes.text).toBe(403);
    expect(unscopedRes.body.code).toBe("PORTAL_SCOPE");
    expect(companyNotice.id).toBeTruthy();
    expect(accountNotice.id).toBeTruthy();
  });

  it("allows an assigned NR firm_admin without company_users membership to read assigned client notices and 404s unassigned clients", async () => {
    const NR_FIRM_ID = "00000000-0000-4000-8000-000000000001";
    const staff = await h.createTenant({ name: "NR Admin Staff", firmRole: "firm_admin" });
    const assignedClient = await h.createSecondTenant({
      name: "Assigned Client Co",
      companyColumns: { company_type: "client" },
    });
    const unassignedClient = await h.createSecondTenant({
      name: "Unassigned Client Co",
      companyColumns: { company_type: "client" },
    });

    await h.sql(
      `INSERT INTO firm_client_links (firm_id, company_id, status)
       VALUES ($1, $2, 'active'), ($1, $3, 'active')`,
      [NR_FIRM_ID, assignedClient.company.id, unassignedClient.company.id]
    );
    await h.sql(
      `INSERT INTO firm_staff_assignments (user_id, company_id, firm_id)
       VALUES ($1, $2, $3)`,
      [staff.user.id, assignedClient.company.id, NR_FIRM_ID]
    );

    // Confirm the staff member has no company_users membership in either client company.
    const memberships = await h.sql<{ id: string }>(
      `SELECT id FROM company_users WHERE user_id = $1 AND company_id = ANY($2::uuid[])`,
      [staff.user.id, [assignedClient.company.id, unassignedClient.company.id]]
    );
    expect(memberships).toHaveLength(0);

    const [assignedNotice, unassignedNotice, ownNotice] = await h.sql<{ id: string }>(
      `INSERT INTO notifications (user_id, company_id, type, title, message)
       VALUES ($1, $2, 'system', 'Assigned client notice', 'Visible to assigned firm_admin'),
              ($1, $3, 'system', 'Unassigned client notice', 'Must remain hidden'),
              ($1, $4, 'system', 'Own company notice', 'Counts in otherCompaniesUnread')
       RETURNING id`,
      [staff.user.id, assignedClient.company.id, unassignedClient.company.id, staff.company.id]
    );

    const assignedRes = await staff.as.get(
      `/api/notifications?companyId=${assignedClient.company.id}`
    );
    expect(assignedRes.status, assignedRes.text).toBe(200);
    expect(assignedRes.body.unreadCount).toBe(1);
    expect(assignedRes.body.otherCompaniesUnread).toBe(1);
    expect(assignedRes.body.notifications).toEqual([
      expect.objectContaining({
        id: assignedNotice.id,
        companyId: assignedClient.company.id,
        companyName: assignedClient.company.name,
      }),
    ]);

    const unassignedRes = await staff.as.get(
      `/api/notifications?companyId=${unassignedClient.company.id}`
    );
    expect(unassignedRes.status, unassignedRes.text).toBe(404);

    const allRes = await staff.as.get("/api/notifications");
    expect(allRes.status, allRes.text).toBe(200);
    expect(allRes.body.unreadCount).toBe(2);
    expect(allRes.body.otherCompaniesUnread).toBe(0);
    expect(allRes.body.notifications.map((n: { id: string }) => n.id)).toEqual(
      expect.arrayContaining([assignedNotice.id, ownNotice.id])
    );
    expect(allRes.body.notifications).not.toContainEqual(
      expect.objectContaining({ id: unassignedNotice.id })
    );
  });

  it("hides a soft-deleted company's notifications from scoped GET, unscoped GET, and otherCompaniesUnread", async () => {
    const { actor, alpha, echo, alphaNotice, echoNotice, accountNotice } =
      await setupMultiCompanyUser();

    await h.sql(`UPDATE companies SET deleted_at = NOW() WHERE id = $1`, [echo.id]);

    const unscopedRes = await actor.as.get("/api/notifications");
    expect(unscopedRes.status, unscopedRes.text).toBe(200);
    expect(unscopedRes.body.unreadCount).toBe(2);
    expect(unscopedRes.body.otherCompaniesUnread).toBe(0);
    expect(unscopedRes.body.notifications).not.toContainEqual(
      expect.objectContaining({ id: echoNotice.id })
    );
    expect(unscopedRes.body.notifications.map((n: { id: string }) => n.id)).toEqual(
      expect.arrayContaining([alphaNotice.id, accountNotice.id])
    );

    const alphaRes = await actor.as.get(`/api/notifications?companyId=${alpha.id}`);
    expect(alphaRes.status, alphaRes.text).toBe(200);
    expect(alphaRes.body.unreadCount).toBe(2);
    expect(alphaRes.body.otherCompaniesUnread).toBe(0);
    expect(alphaRes.body.notifications).not.toContainEqual(
      expect.objectContaining({ id: echoNotice.id })
    );

    const echoRes = await actor.as.get(`/api/notifications?companyId=${echo.id}`);
    expect(echoRes.status, echoRes.text).toBe(200);
    expect(echoRes.body.notifications).not.toContainEqual(
      expect.objectContaining({ id: echoNotice.id })
    );
    expect(echoRes.body.notifications).toEqual([
      expect.objectContaining({ id: accountNotice.id, companyId: null }),
    ]);
    expect(echoRes.body.unreadCount).toBe(1);
    expect(echoRes.body.otherCompaniesUnread).toBe(1);
  });
});
