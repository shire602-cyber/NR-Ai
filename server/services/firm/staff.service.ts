/**
 * One firm-staff model (W5-D, R15-03).
 *
 * "Firm staff" = users holding a firm role in the caller's firm
 * (shared/access.ts FIRM_ROLES; NR via users.firm_role, other firms via
 * firm_members). Never isAdmin. Every staff listing, assignment and workload
 * endpoint (GET /firm/staff, POST /firm/clients/:id/assign-staff,
 * POST /firm/command-center/staff/assign, GET /firm/command-center/staff/workload)
 * goes through this module.
 */
import {
  companiesListingWithAccess,
  tidyRecipientsOfUsers,
} from "../report-render/recipient-cleanup";
import { and, desc, eq, inArray, isNull, ne, notExists, notInArray, or } from "drizzle-orm";
import { databaseUtcNow } from "../../config/database-time";
import { db } from "../../db";
import { DomainError } from "../../errors";
import {
  companies,
  companyUsers,
  firmClientLinks,
  firmCompanyGrants,
  firmMembers,
  firms,
  firmStaffAccessRequests,
  firmStaffAssignments,
  firmTimeEntries,
  users,
} from "../../../shared/schema";
import {
  companyRoleForLink,
  FIRM_ROLE_COMPANY_ROLE,
  firmRoleHasPermission,
  firmRoleSeesAllClients,
  isFirmRole,
  type FirmRole,
} from "../../../shared/access";
import { lockFirmMembership, requireFirmOwner } from "./ownership";
import { permissionsForRole } from "../../../shared/permissions";
import {
  accessibleClientCondition,
  accessibleClientsQuery,
  activeLinkForCompany,
  assertClientOwnerScoped,
  assertNoUnresolvedFirmAccess,
  canAccessFirmClient,
  linkInForce,
  lockClientCompany,
  grantCompanyAccess,
  isFirmClient,
  listFirmMembers,
  reconcileCompanyMembershipOrigin,
  lockFirmClientAccess,
  lockFirmTimerUser,
  lockFirmLinkAuthority,
  resolveFirmContext,
  revokeCompanyAccess,
  settleFirmTimersAtAccessLoss,
  type FirmContext,
} from "./scope";

export const ASSIGNMENT_ROLES = ["accountant", "reviewer", "manager", "preparer"] as const;
export type AssignmentRole = (typeof ASSIGNMENT_ROLES)[number];

export interface StaffAssignmentRow {
  companyId: string;
  companyName: string;
  companyType: string;
  role: string;
}

export interface FirmStaffRow {
  id: string;
  name: string;
  email: string;
  firmRole: FirmRole;
  lastLoginAt: Date | null;
  createdAt: Date | null;
  assignedClients: StaffAssignmentRow[];
  assignedClientCount: number;
}

/** Staff of the caller's firm with their client assignments (within the firm). */
export async function listFirmStaff(ctx: FirmContext): Promise<FirmStaffRow[]> {
  const members = await listFirmMembers(ctx.firmId, ctx.isNr);
  if (members.length === 0) return [];
  const ids = members.map((m) => m.userId);
  const [profiles, assignments] = await Promise.all([
    db
      .select({ id: users.id, lastLoginAt: users.lastLoginAt, createdAt: users.createdAt })
      .from(users)
      .where(inArray(users.id, ids)) as Promise<
      Array<{ id: string; lastLoginAt: Date | null; createdAt: Date | null }>
    >,
    db
      .select({
        userId: firmStaffAssignments.userId,
        companyId: firmStaffAssignments.companyId,
        role: firmStaffAssignments.role,
        companyName: companies.name,
        companyType: companies.companyType,
      })
      .from(firmStaffAssignments)
      .innerJoin(companies, eq(companies.id, firmStaffAssignments.companyId))
      .where(
        and(inArray(firmStaffAssignments.userId, ids), accessibleClientCondition(ctx))
      ) as Promise<Array<StaffAssignmentRow & { userId: string }>>,
  ]);
  const profileById = new Map(profiles.map((p) => [p.id, p]));
  return members.map((m) => {
    const mine = assignments
      .filter((a) => a.userId === m.userId)
      .map(({ userId: _u, ...rest }) => rest);
    return {
      id: m.userId,
      name: m.name,
      email: m.email,
      firmRole: m.role,
      lastLoginAt: profileById.get(m.userId)?.lastLoginAt ?? null,
      createdAt: profileById.get(m.userId)?.createdAt ?? null,
      assignedClients: mine,
      assignedClientCount: mine.length,
    };
  });
}

export interface StaffWorkloadInputRow {
  userId: string;
  userName: string;
  userEmail: string;
  assignments: Array<{ companyId: string; role: string }>;
}

/** Workload input for the command centre: same staff definition as listFirmStaff. */
export async function staffWorkloadInput(ctx: FirmContext): Promise<StaffWorkloadInputRow[]> {
  const staff = await listFirmStaff(ctx);
  return staff.map((s) => ({
    userId: s.id,
    userName: s.name,
    userEmail: s.email,
    assignments: s.assignedClients.map((a) => ({ companyId: a.companyId, role: a.role })),
  }));
}

export interface AssignStaffInput {
  staffUserId: string;
  companyId: string;
  action: "assign" | "unassign";
  role?: string;
}

/**
 * The one assignment service. Requires firm.staff.manage; the client must be
 * in the caller's firm and the staff member must hold a role in the same firm.
 */
export interface AssignStaffResult {
  action: "assign" | "unassign";
  companyId: string;
  staffUserId: string;
  role: string;
  /** pending_owner_approval: the client owner has not yet approved this person (no access exists). */
  status: "assigned" | "pending_owner_approval";
  requestId?: string;
}

export async function assignStaff(
  ctx: FirmContext,
  input: AssignStaffInput
): Promise<AssignStaffResult> {
  if (!ctx.platformAdmin && !firmRoleHasPermission(ctx.role, "firm.staff.manage")) {
    throw new DomainError("FIRM_PERMISSION_DENIED", 403, { permission: "firm.staff.manage" });
  }
  const { staffUserId, companyId, action } = input;
  const role = input.role ?? "accountant";
  let pending: { requestId: string } | null = null;
  await db.transaction(async (tx) => {
    await lockFirmTimerUser(tx, staffUserId);
    await lockFirmMembership(tx, ctx.firmId);
    await lockFirmClientAccess(tx, companyId);
    await lockFirmLinkAuthority(ctx, "firm.staff.manage", tx);
    if (!(await isFirmClient(ctx, companyId, tx))) throw new DomainError("CLIENT_NOT_FOUND", 404);
    const [staffUser] = await tx
      .select({ firmRole: users.firmRole, userType: users.userType })
      .from(users)
      .where(eq(users.id, staffUserId))
      .for("update");
    if (!staffUser) throw new DomainError("STAFF_NOT_FOUND", 404);
    const staff = await resolveFirmContext(
      { id: staffUserId, ...staffUser, isAdmin: false },
      tx,
      ctx.firmId
    );
    if (!staff || staff.firmId !== ctx.firmId) {
      throw new DomainError("NOT_FIRM_STAFF", 400, undefined, "User is not a firm staff member");
    }

    if (action === "assign") {
      // B1: an external practice needs the client owner approval for each staff member below
      // firm owner. Without it there is a request and no assignment, grant or membership.
      if (!ctx.isNr && !ctx.platformAdmin && !firmRoleSeesAllClients(staff.role)) {
        const [link] = await tx
          .select({ id: firmClientLinks.id, staffApproval: firmClientLinks.staffApproval })
          .from(firmClientLinks)
          .where(
            and(
              eq(firmClientLinks.firmId, ctx.firmId),
              eq(firmClientLinks.companyId, companyId),
              eq(firmClientLinks.status, "active")
            )
          )
          .limit(1);
        const [approved] = await tx
          .select({ userId: firmStaffAssignments.userId })
          .from(firmStaffAssignments)
          .where(
            and(
              eq(firmStaffAssignments.userId, staffUserId),
              eq(firmStaffAssignments.companyId, companyId),
              eq(firmStaffAssignments.firmId, ctx.firmId)
            )
          );
        if (link?.staffApproval === "owner_approval" && !approved) {
          const [created] = await tx
            .insert(firmStaffAccessRequests)
            .values({
              firmId: ctx.firmId,
              companyId,
              linkId: link.id,
              userId: staffUserId,
              role,
              requestedBy: ctx.userId,
            })
            .onConflictDoNothing()
            .returning({ id: firmStaffAccessRequests.id });
          const [open] = created
            ? [created]
            : await tx
                .select({ id: firmStaffAccessRequests.id })
                .from(firmStaffAccessRequests)
                .where(
                  and(
                    eq(firmStaffAccessRequests.firmId, ctx.firmId),
                    eq(firmStaffAccessRequests.companyId, companyId),
                    eq(firmStaffAccessRequests.userId, staffUserId),
                    eq(firmStaffAccessRequests.status, "requested")
                  )
                );
          pending = { requestId: open.id };
          return;
        }
      }
      await tx
        .insert(firmStaffAssignments)
        .values({ userId: staffUserId, companyId, role, firmId: ctx.firmId })
        .onConflictDoUpdate({
          target: [firmStaffAssignments.userId, firmStaffAssignments.companyId],
          set: { role },
        });
      await grantCompanyAccess(
        { firmId: ctx.firmId, userId: staffUserId, companyId, role: staff.role },
        tx
      );
      return;
    }

    const tracking = firmRoleHasPermission(staff.role, "firm.time.track");
    const authorized = tracking && (await canAccessFirmClient(staff, companyId, tx));
    const endedAt = new Date();
    await revokeCompanyAccess(
      { firmId: ctx.firmId, isNr: ctx.isNr, companyId, userId: staffUserId },
      tx
    );
    // Unassignment can leave an independent membership or an all-client role intact.
    if (tracking && (await canAccessFirmClient(staff, companyId, tx))) return;
    await settleFirmTimersAtAccessLoss(
      tx,
      and(memberTimerScope(ctx, staffUserId), eq(firmTimeEntries.companyId, companyId))!,
      inArray(firmTimeEntries.companyId, authorized ? [companyId] : []),
      endedAt
    );
  });
  const waiting = pending as { requestId: string } | null;
  if (waiting) {
    return { action, companyId, staffUserId, role, status: "pending_owner_approval", ...waiting };
  }
  return { action, companyId, staffUserId, role, status: "assigned" };
}

// ─── Client-owner approval of practice staff (B1) ────────────────────────────

/** Open and recent staff requests for a client, visible to its owner only. */
export async function listStaffRequestsForClient(ownerId: string, companyId: string) {
  await assertClientOwnerScoped(ownerId, companyId, db);
  return db
    .select({
      id: firmStaffAccessRequests.id,
      firmId: firmStaffAccessRequests.firmId,
      firmName: firms.name,
      userId: firmStaffAccessRequests.userId,
      staffName: users.name,
      staffEmail: users.email,
      role: firmStaffAccessRequests.role,
      status: firmStaffAccessRequests.status,
      requestedAt: firmStaffAccessRequests.requestedAt,
      decidedAt: firmStaffAccessRequests.decidedAt,
    })
    .from(firmStaffAccessRequests)
    .innerJoin(firms, eq(firms.id, firmStaffAccessRequests.firmId))
    .innerJoin(users, eq(users.id, firmStaffAccessRequests.userId))
    .where(eq(firmStaffAccessRequests.companyId, companyId))
    .orderBy(desc(firmStaffAccessRequests.requestedAt))
    .limit(200);
}

/** The firm side: pending requests for clients the caller may access. */
export async function listStaffRequestsForFirm(ctx: FirmContext) {
  return db
    .select({
      id: firmStaffAccessRequests.id,
      companyId: firmStaffAccessRequests.companyId,
      companyName: companies.name,
      userId: firmStaffAccessRequests.userId,
      role: firmStaffAccessRequests.role,
      status: firmStaffAccessRequests.status,
      requestedAt: firmStaffAccessRequests.requestedAt,
    })
    .from(firmStaffAccessRequests)
    .innerJoin(companies, eq(companies.id, firmStaffAccessRequests.companyId))
    .where(and(eq(firmStaffAccessRequests.firmId, ctx.firmId), accessibleClientCondition(ctx)))
    .orderBy(desc(firmStaffAccessRequests.requestedAt))
    .limit(200);
}

export async function decideStaffRequest(input: {
  ownerId: string;
  companyId: string;
  requestId: string;
  decision: "approve" | "reject";
  note?: string | null;
}): Promise<{ status: "approved" | "rejected" | "cancelled"; firmId: string; userId: string }> {
  const [preview] = await db
    .select({ firmId: firmStaffAccessRequests.firmId, userId: firmStaffAccessRequests.userId })
    .from(firmStaffAccessRequests)
    .where(
      and(
        eq(firmStaffAccessRequests.id, input.requestId),
        eq(firmStaffAccessRequests.companyId, input.companyId)
      )
    );
  if (!preview) throw new DomainError("STAFF_REQUEST_NOT_FOUND", 404);
  return db.transaction(async (tx) => {
    await lockFirmTimerUser(tx, preview.userId);
    await lockFirmMembership(tx, preview.firmId);
    await lockFirmClientAccess(tx, input.companyId);
    await lockClientCompany(input.companyId, tx);
    await assertClientOwnerScoped(input.ownerId, input.companyId, tx);
    const [request] = await tx
      .select()
      .from(firmStaffAccessRequests)
      .where(
        and(
          eq(firmStaffAccessRequests.id, input.requestId),
          eq(firmStaffAccessRequests.companyId, input.companyId),
          eq(firmStaffAccessRequests.status, "requested")
        )
      )
      .for("update");
    if (!request) throw new DomainError("STAFF_REQUEST_NOT_FOUND", 404);
    const decided = {
      decidedBy: input.ownerId,
      decidedAt: databaseUtcNow,
      decisionNote: input.note ?? null,
    };
    if (input.decision === "reject") {
      await tx
        .update(firmStaffAccessRequests)
        .set({ status: "rejected", ...decided })
        .where(eq(firmStaffAccessRequests.id, request.id));
      return { status: "rejected" as const, firmId: request.firmId, userId: request.userId };
    }
    const [link] = await tx
      .select({ id: firmClientLinks.id })
      .from(firmClientLinks)
      .where(
        and(
          eq(firmClientLinks.id, request.linkId),
          eq(firmClientLinks.firmId, request.firmId),
          eq(firmClientLinks.companyId, input.companyId),
          linkInForce()
        )
      );
    if (!link) throw new DomainError("LINK_NOT_FOUND", 404);
    const staff = await resolveFirmContext(
      { id: request.userId, isAdmin: false },
      tx,
      request.firmId
    );
    if (!staff || staff.firmId !== request.firmId) {
      await tx
        .update(firmStaffAccessRequests)
        .set({ status: "cancelled", ...decided, decisionNote: "Not on the practice roster" })
        .where(eq(firmStaffAccessRequests.id, request.id));
      // Persist the cancellation: the caller reports the conflict after this commits.
      return { status: "cancelled" as const, firmId: request.firmId, userId: request.userId };
    }
    await tx
      .insert(firmStaffAssignments)
      .values({
        userId: request.userId,
        companyId: input.companyId,
        role: request.role,
        firmId: request.firmId,
      })
      .onConflictDoUpdate({
        target: [firmStaffAssignments.userId, firmStaffAssignments.companyId],
        set: { role: request.role },
      });
    await grantCompanyAccess(
      {
        firmId: request.firmId,
        userId: request.userId,
        companyId: input.companyId,
        role: staff.role,
      },
      tx
    );
    await tx
      .update(firmStaffAccessRequests)
      .set({ status: "approved", ...decided })
      .where(eq(firmStaffAccessRequests.id, request.id));
    return { status: "approved" as const, firmId: request.firmId, userId: request.userId };
  });
}

/** The client owner removes one practice staff member; other staff and direct roles stay. */
export async function removeStaffByOwner(
  ownerId: string,
  companyId: string,
  staffUserId: string
): Promise<{ firmId: string }> {
  return db.transaction(async (tx) => {
    await lockFirmTimerUser(tx, staffUserId);
    await lockFirmClientAccess(tx, companyId);
    await lockClientCompany(companyId, tx);
    await assertClientOwnerScoped(ownerId, companyId, tx);
    const link = await activeLinkForCompany(companyId, tx);
    if (!link) throw new DomainError("LINK_NOT_FOUND", 404);
    const [firm] = await tx
      .select({ isNr: firms.isNr })
      .from(firms)
      .where(eq(firms.id, link.firmId));
    await tx
      .update(firmStaffAccessRequests)
      .set({
        status: "cancelled",
        decidedBy: ownerId,
        decidedAt: databaseUtcNow,
        decisionNote: "Removed by the client owner",
      })
      .where(
        and(
          eq(firmStaffAccessRequests.firmId, link.firmId),
          eq(firmStaffAccessRequests.companyId, companyId),
          eq(firmStaffAccessRequests.userId, staffUserId),
          eq(firmStaffAccessRequests.status, "requested")
        )
      );
    await revokeCompanyAccess(
      { firmId: link.firmId, isNr: firm?.isNr ?? false, companyId, userId: staffUserId },
      tx
    );
    return { firmId: link.firmId };
  });
}

// ─── Firm members ────────────────────────────────────────────────────────────

type FirmTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

async function lockFirmMemberChange(tx: FirmTransaction, ctx: FirmContext, userId: string) {
  await lockFirmTimerUser(tx, userId);
  await lockFirmMembership(tx, ctx.firmId);
  const current = await resolveFirmContext({ id: ctx.userId }, tx, ctx.firmId);
  if (current?.firmId !== ctx.firmId || !firmRoleHasPermission(current.role, "firm.staff.manage")) {
    throw new DomainError("FIRM_PERMISSION_DENIED", 403, { permission: "firm.staff.manage" });
  }
}

function memberTimerScope(ctx: FirmContext, userId: string) {
  return and(eq(firmTimeEntries.firmId, ctx.firmId), eq(firmTimeEntries.userId, userId))!;
}

async function lockMemberClients(tx: FirmTransaction, ctx: FirmContext, userId: string) {
  const readGrants = () =>
    tx
      .select({
        companyId: firmCompanyGrants.companyId,
        membershipId: firmCompanyGrants.membershipId,
      })
      .from(firmCompanyGrants)
      .where(and(eq(firmCompanyGrants.firmId, ctx.firmId), eq(firmCompanyGrants.userId, userId)));
  const grants = await readGrants();
  const assignments = await tx
    .select({ companyId: firmStaffAssignments.companyId })
    .from(firmStaffAssignments)
    .where(
      and(
        eq(firmStaffAssignments.userId, userId),
        or(isNull(firmStaffAssignments.firmId), eq(firmStaffAssignments.firmId, ctx.firmId))
      )
    );
  const [timer] = await tx
    .select({ companyId: firmTimeEntries.companyId })
    .from(firmTimeEntries)
    .where(and(memberTimerScope(ctx, userId), eq(firmTimeEntries.status, "running")))
    .limit(1);
  const ids = [
    ...new Set(
      [...grants, ...assignments, ...(timer ? [timer] : [])].map(({ companyId }) => companyId)
    ),
  ].sort();
  for (const id of ids) await lockFirmClientAccess(tx, id);
  await tx.select({ id: users.id }).from(users).where(eq(users.id, userId)).for("update");
  for (const { companyId } of grants) await reconcileCompanyMembershipOrigin(companyId, userId, tx);
  return { grants: await readGrants(), assignments, timerCompanyId: timer?.companyId };
}

/** Only the existing running timer can accrue time at the role or access change. */
async function authorizedTimerClients(
  tx: FirmTransaction,
  member: FirmContext | null,
  companyId?: string
) {
  return companyId &&
    member &&
    firmRoleHasPermission(member.role, "firm.time.track") &&
    (await canAccessFirmClient(member, companyId, tx))
    ? [companyId]
    : [];
}

/** Add an existing user to the caller's firm (firm.staff.manage). */
export async function addFirmMember(
  ctx: FirmContext,
  input: { email: string; role: FirmRole }
): Promise<{ userId: string; role: FirmRole }> {
  if (!ctx.platformAdmin && !firmRoleHasPermission(ctx.role, "firm.staff.manage")) {
    throw new DomainError("FIRM_PERMISSION_DENIED", 403, { permission: "firm.staff.manage" });
  }
  const [u] = await db
    .select({ id: users.id })
    .from(users)
    .where(eq(users.email, input.email.trim().toLowerCase()))
    .limit(1);
  if (!u) throw new DomainError("USER_NOT_FOUND", 404);
  await setFirmMemberRole(ctx, u.id, input.role);
  return { userId: u.id, role: input.role };
}

async function setFirmMemberRole(
  ctx: FirmContext,
  userId: string,
  role: FirmRole,
  existingOnly = false
): Promise<void> {
  if (!isFirmRole(role)) throw new DomainError("INVALID_FIRM_ROLE", 400);
  await db.transaction(async (tx) => {
    await lockFirmMemberChange(tx, ctx, userId);
    const [user] = await tx
      .select({ role: users.firmRole, userType: users.userType })
      .from(users)
      .where(eq(users.id, userId))
      .limit(1);
    if (!user) throw new DomainError(existingOnly ? "STAFF_NOT_FOUND" : "USER_NOT_FOUND", 404);
    if (user.userType === "client_portal") throw new DomainError("FIRM_MEMBER_INELIGIBLE", 409);
    const asActor = { id: userId, firmRole: user.role, isAdmin: false, userType: user.userType };
    const previous = await resolveFirmContext(asActor, tx, ctx.firmId);
    if (existingOnly && previous?.firmId !== ctx.firmId)
      throw new DomainError("STAFF_NOT_FOUND", 404);
    // NR staff keep their internal privileges separate: they never join an external roster.
    if (isFirmRole(user.role) && !ctx.isNr) throw new DomainError("USER_IN_OTHER_FIRM", 409);
    if (previous && previous.firmId !== ctx.firmId)
      throw new DomainError("USER_IN_OTHER_FIRM", 409);
    // Joining a second practice goes through that person own acceptance (member invitation),
    // never through an owner typing their email.
    const rosters = await tx
      .select({ firmId: firmMembers.firmId })
      .from(firmMembers)
      .where(eq(firmMembers.userId, userId));
    if (!previous && rosters.some((row) => row.firmId !== ctx.firmId)) {
      throw new DomainError("USER_IN_OTHER_FIRM", 409);
    }
    if (previous?.role === "firm_owner" && role !== "firm_owner") {
      await requireFirmOwner(tx, ctx.firmId, userId);
    }
    const { grants, assignments, timerCompanyId } = await lockMemberClients(tx, ctx, userId);
    const companyRole = FIRM_ROLE_COMPANY_ROLE[role];
    const nextPermissions = permissionsForRole(companyRole);
    if (
      previous &&
      permissionsForRole(FIRM_ROLE_COMPANY_ROLE[previous.role]).some(
        (permission) => !nextPermissions.includes(permission)
      )
    ) {
      for (const { companyId, membershipId } of grants) {
        if (membershipId) continue;
        await assertNoUnresolvedFirmAccess(
          tx,
          companyId,
          and(eq(firmCompanyGrants.firmId, ctx.firmId), eq(firmCompanyGrants.userId, userId)),
          companyRole
        );
      }
    }
    const authorized = await authorizedTimerClients(tx, previous, timerCompanyId);
    const changedAt = new Date();
    await tx
      .insert(firmMembers)
      .values({ firmId: ctx.firmId, userId, role, invitedBy: ctx.userId })
      .onConflictDoUpdate({
        target: [firmMembers.firmId, firmMembers.userId],
        set: { role, updatedAt: changedAt },
      });
    // NR keeps users.firm_role as the legacy source of truth.
    if (ctx.isNr) await tx.update(users).set({ firmRole: role }).where(eq(users.id, userId));

    const explicitAssignments = new Set(assignments.map(({ companyId }) => companyId));
    for (const { companyId, membershipId } of grants) {
      const implicitOwnerGrant =
        previous &&
        firmRoleSeesAllClients(previous.role) &&
        !firmRoleSeesAllClients(role) &&
        !explicitAssignments.has(companyId);
      if (implicitOwnerGrant || !(await isFirmClient(ctx, companyId, tx))) {
        await revokeCompanyAccess({ firmId: ctx.firmId, isNr: ctx.isNr, companyId, userId }, tx);
        continue;
      }
      if (!membershipId) continue;
      // The link level caps the role, whatever the new firm role would allow (B1).
      const [link] = await tx
        .select({ accessLevel: firmClientLinks.accessLevel })
        .from(firmClientLinks)
        .where(
          and(
            eq(firmClientLinks.firmId, ctx.firmId),
            eq(firmClientLinks.companyId, companyId),
            eq(firmClientLinks.status, "active")
          )
        )
        .limit(1);
      await tx
        .update(companyUsers)
        .set({ role: companyRoleForLink(role, link?.accessLevel) })
        .where(
          and(
            eq(companyUsers.id, membershipId),
            eq(companyUsers.companyId, companyId),
            eq(companyUsers.userId, userId),
            ne(companyUsers.role, "owner")
          )
        );
    }

    if (!previous || previous.role === role) return;
    const next: FirmContext = {
      firmId: ctx.firmId,
      isNr: ctx.isNr,
      role,
      userId,
      platformAdmin: false,
    };
    const changedScope = and(
      memberTimerScope(ctx, userId),
      firmRoleHasPermission(role, "firm.time.track")
        ? notInArray(firmTimeEntries.companyId, accessibleClientsQuery(next))
        : undefined
    )!;
    await settleFirmTimersAtAccessLoss(
      tx,
      changedScope,
      inArray(firmTimeEntries.companyId, authorized),
      changedAt
    );
  });
}

export async function updateFirmMember(
  ctx: FirmContext,
  userId: string,
  role: FirmRole
): Promise<void> {
  if (!ctx.platformAdmin && !firmRoleHasPermission(ctx.role, "firm.staff.manage")) {
    throw new DomainError("FIRM_PERMISSION_DENIED", 403, { permission: "firm.staff.manage" });
  }
  await setFirmMemberRole(ctx, userId, role, true);
}

export async function removeFirmMember(ctx: FirmContext, userId: string): Promise<void> {
  if (!ctx.platformAdmin && !firmRoleHasPermission(ctx.role, "firm.staff.manage")) {
    throw new DomainError("FIRM_PERMISSION_DENIED", 403, { permission: "firm.staff.manage" });
  }
  await db.transaction(async (tx) => {
    await lockFirmMemberChange(tx, ctx, userId);
    const target = await resolveFirmContext({ id: userId, isAdmin: false }, tx, ctx.firmId);
    if (target?.firmId !== ctx.firmId) throw new DomainError("STAFF_NOT_FOUND", 404);
    if (target.role === "firm_owner") {
      await requireFirmOwner(tx, ctx.firmId, userId);
    }
    // Companies whose lists name this person while they still have access: only these are tidied.
    const listedWithAccess = await companiesListingWithAccess(tx, userId);
    const { grants, assignments, timerCompanyId } = await lockMemberClients(tx, ctx, userId);
    const authorized = await authorizedTimerClients(tx, target, timerCompanyId);
    const endedAt = new Date();
    const previouslyGranted = new Set(grants.map(({ companyId }) => companyId));
    const companyIds = new Set([
      ...previouslyGranted,
      ...assignments.map(({ companyId }) => companyId),
    ]);
    for (const companyId of companyIds) {
      if (previouslyGranted.has(companyId) || (await isFirmClient(ctx, companyId, tx))) {
        await revokeCompanyAccess({ firmId: ctx.firmId, isNr: ctx.isNr, companyId, userId }, tx);
      }
    }
    // A departing platform admin with a direct role must keep that role's provenance.
    // Otherwise scoped provider routes would fall back to platform-wide authority.
    const retainedAdminMembership = tx
      .select({ id: companyUsers.id })
      .from(companyUsers)
      .innerJoin(users, eq(users.id, companyUsers.userId))
      .where(
        and(
          eq(companyUsers.companyId, firmCompanyGrants.companyId),
          eq(companyUsers.userId, userId),
          eq(users.isAdmin, true)
        )
      );
    await tx
      .delete(firmCompanyGrants)
      .where(
        and(
          eq(firmCompanyGrants.firmId, ctx.firmId),
          eq(firmCompanyGrants.userId, userId),
          notExists(retainedAdminMembership)
        )
      );
    await tx
      .update(firmStaffAccessRequests)
      .set({ status: "cancelled", decidedAt: databaseUtcNow, decisionNote: "Left the roster" })
      .where(
        and(
          eq(firmStaffAccessRequests.firmId, ctx.firmId),
          eq(firmStaffAccessRequests.userId, userId),
          eq(firmStaffAccessRequests.status, "requested")
        )
      );
    await tx
      .delete(firmMembers)
      .where(and(eq(firmMembers.userId, userId), eq(firmMembers.firmId, ctx.firmId)));
    if (ctx.isNr) await tx.update(users).set({ firmRole: null }).where(eq(users.id, userId));
    await tidyRecipientsOfUsers(tx, [userId], listedWithAccess);
    await settleFirmTimersAtAccessLoss(
      tx,
      memberTimerScope(ctx, userId),
      inArray(firmTimeEntries.companyId, authorized),
      endedAt
    );
  });
}
