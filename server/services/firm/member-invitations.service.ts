/**
 * Practice roster invitations (B1).
 *
 * A person can work for several practices, but only by accepting an invitation with their own
 * account: the invitation names an email, the accepting user's verified email must match, it
 * expires, and it works once. A forwarded, stale, revoked or already-used invitation answers 404
 * (410 when it expired for the person it was meant for) and changes nothing. NR staff and
 * platform admins keep their internal privileges separate and cannot join an external roster.
 */
import { and, desc, eq, gt, sql } from "drizzle-orm";
import { databaseUtcNow } from "../../config/database-time";
import { db } from "../../db";
import { DomainError } from "../../errors";
import { firmMemberInvitations, firmMembers, firms, users } from "../../../shared/schema";
import { firmRoleHasPermission, isFirmRole, type FirmRole } from "../../../shared/access";
import { lockFirmMembership } from "./ownership";
import { lockFirmLinkAuthority, lockFirmTimerUser, type FirmContext } from "./scope";

export const MEMBER_INVITATION_TTL_DAYS = 14;
const deadline = sql`(${databaseUtcNow} + (${MEMBER_INVITATION_TTL_DAYS}::int * interval '1 day'))`;

function normalizedEmail(email: string) {
  return email.trim().toLowerCase();
}

export async function inviteFirmMember(
  ctx: FirmContext,
  input: { email: string; role: FirmRole }
): Promise<typeof firmMemberInvitations.$inferSelect> {
  if (ctx.isNr) {
    // NR staff are managed through users.firm_role, never through external roster invitations.
    throw new DomainError("FIRM_INVITATION_NOT_AVAILABLE", 409);
  }
  if (!isFirmRole(input.role)) throw new DomainError("INVALID_FIRM_ROLE", 400);
  const email = normalizedEmail(input.email);
  return db.transaction(async (tx) => {
    await lockFirmMembership(tx, ctx.firmId);
    await lockFirmLinkAuthority(ctx, "firm.staff.manage", tx);
    const [open] = await tx
      .select()
      .from(firmMemberInvitations)
      .where(
        and(
          eq(firmMemberInvitations.firmId, ctx.firmId),
          sql`lower(${firmMemberInvitations.inviteeEmail}) = ${email}`,
          eq(firmMemberInvitations.status, "invited")
        )
      );
    if (open) {
      const [refreshed] = await tx
        .update(firmMemberInvitations)
        .set({ role: input.role, expiresAt: deadline as unknown as Date })
        .where(eq(firmMemberInvitations.id, open.id))
        .returning();
      return refreshed;
    }
    const [created] = await tx
      .insert(firmMemberInvitations)
      .values({
        firmId: ctx.firmId,
        inviteeEmail: email,
        role: input.role,
        invitedBy: ctx.userId,
        expiresAt: deadline as unknown as Date,
      })
      .returning();
    return created;
  });
}

export async function listFirmMemberInvitations(ctx: FirmContext) {
  if (!ctx.platformAdmin && !firmRoleHasPermission(ctx.role, "firm.staff.manage")) {
    throw new DomainError("FIRM_PERMISSION_DENIED", 403, { permission: "firm.staff.manage" });
  }
  return db
    .select()
    .from(firmMemberInvitations)
    .where(eq(firmMemberInvitations.firmId, ctx.firmId))
    .orderBy(desc(firmMemberInvitations.invitedAt))
    .limit(200);
}

export async function revokeFirmMemberInvitation(ctx: FirmContext, id: string): Promise<void> {
  await db.transaction(async (tx) => {
    await lockFirmMembership(tx, ctx.firmId);
    await lockFirmLinkAuthority(ctx, "firm.staff.manage", tx);
    const [revoked] = await tx
      .update(firmMemberInvitations)
      .set({ status: "revoked", revokedBy: ctx.userId, revokedAt: databaseUtcNow })
      .where(
        and(
          eq(firmMemberInvitations.id, id),
          eq(firmMemberInvitations.firmId, ctx.firmId),
          eq(firmMemberInvitations.status, "invited")
        )
      )
      .returning({ id: firmMemberInvitations.id });
    if (!revoked) throw new DomainError("INVITATION_NOT_FOUND", 404);
  });
}

/** Open invitations addressed to this account email. */
export async function listMyMemberInvitations(user: { id: string; email: string }) {
  return db
    .select({
      id: firmMemberInvitations.id,
      firmId: firmMemberInvitations.firmId,
      firmName: firms.name,
      role: firmMemberInvitations.role,
      expiresAt: firmMemberInvitations.expiresAt,
    })
    .from(firmMemberInvitations)
    .innerJoin(firms, eq(firms.id, firmMemberInvitations.firmId))
    .where(
      and(
        eq(firmMemberInvitations.status, "invited"),
        gt(firmMemberInvitations.expiresAt, databaseUtcNow),
        eq(firms.status, "active"),
        sql`lower(btrim(${firmMemberInvitations.inviteeEmail})) = ${normalizedEmail(user.email)}`
      )
    )
    .orderBy(desc(firmMemberInvitations.invitedAt));
}

async function loadMine(
  user: { id: string; email: string },
  id: string,
  tx: Pick<typeof db, "select">
) {
  const [row] = await tx
    .select({ invitation: firmMemberInvitations, firmStatus: firms.status, isNr: firms.isNr })
    .from(firmMemberInvitations)
    .innerJoin(firms, eq(firms.id, firmMemberInvitations.firmId))
    .where(
      and(
        eq(firmMemberInvitations.id, id),
        eq(firmMemberInvitations.status, "invited"),
        sql`lower(btrim(${firmMemberInvitations.inviteeEmail})) = ${normalizedEmail(user.email)}`
      )
    )
    .for("update", { of: firmMemberInvitations });
  if (!row || row.firmStatus !== "active" || row.isNr) {
    throw new DomainError("INVITATION_NOT_FOUND", 404);
  }
  if (row.invitation.expiresAt.getTime() <= Date.now()) {
    throw new DomainError("INVITATION_EXPIRED", 410, undefined, "This invitation has expired");
  }
  return row.invitation;
}

export async function acceptMemberInvitation(
  user: { id: string; email: string },
  id: string
): Promise<{ firmId: string; role: FirmRole }> {
  const [preview] = await db
    .select({ firmId: firmMemberInvitations.firmId })
    .from(firmMemberInvitations)
    .where(eq(firmMemberInvitations.id, id));
  if (!preview) throw new DomainError("INVITATION_NOT_FOUND", 404);
  return db.transaction(async (tx) => {
    await lockFirmTimerUser(tx, user.id);
    await lockFirmMembership(tx, preview.firmId);
    const [account] = await tx
      .select({
        email: users.email,
        emailVerified: users.emailVerified,
        isAdmin: users.isAdmin,
        firmRole: users.firmRole,
        userType: users.userType,
      })
      .from(users)
      .where(eq(users.id, user.id))
      .for("update");
    if (!account) throw new DomainError("INVITATION_NOT_FOUND", 404);
    // The email on the account row, not the one the caller presents, must match the invitation.
    const invitation = await loadMine({ id: user.id, email: account.email }, id, tx);
    if (account.userType === "client_portal" || account.isAdmin || isFirmRole(account.firmRole)) {
      throw new DomainError("FIRM_MEMBER_INELIGIBLE", 409);
    }
    if (!account.emailVerified) {
      throw new DomainError("EMAIL_NOT_VERIFIED", 403, undefined, "Verify your email first");
    }
    if (!isFirmRole(invitation.role)) throw new DomainError("INVALID_FIRM_ROLE", 400);
    // An invitation never changes the role of someone already on the roster: that goes through
    // the member role change, which reconciles their client access.
    const [existing] = await tx
      .select({ userId: firmMembers.userId })
      .from(firmMembers)
      .where(and(eq(firmMembers.firmId, invitation.firmId), eq(firmMembers.userId, user.id)));
    if (existing) throw new DomainError("ALREADY_FIRM_MEMBER", 409);
    await tx.insert(firmMembers).values({
      firmId: invitation.firmId,
      userId: user.id,
      role: invitation.role,
      invitedBy: invitation.invitedBy,
    });
    await tx
      .update(firmMemberInvitations)
      .set({ status: "accepted", acceptedBy: user.id, acceptedAt: databaseUtcNow })
      .where(eq(firmMemberInvitations.id, invitation.id));
    return { firmId: invitation.firmId, role: invitation.role };
  });
}

export async function declineMemberInvitation(
  user: { id: string; email: string },
  id: string
): Promise<void> {
  await db.transaction(async (tx) => {
    const invitation = await loadMine(user, id, tx);
    await tx
      .update(firmMemberInvitations)
      .set({ status: "declined", revokedBy: user.id, revokedAt: databaseUtcNow })
      .where(eq(firmMemberInvitations.id, invitation.id));
  });
}
