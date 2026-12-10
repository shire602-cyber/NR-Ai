// DatabaseStorage part: Users, password reset tokens, admin user management and user types.
// Domain classes are chained with `extends` and composed into DatabaseStorage in
// server/storage.ts (R20-09); import `storage` from "./storage", not these classes.

import { firmRoleHasPermission, isFirmRole } from "@shared/access";
import {
  companies,
  firmMembers,
  firmTimeEntries,
  customerPortalAccounts,
  emailVerificationTokens,
  passwordResetTokens,
  users,
  type Company,
  type User,
} from "@shared/schema";
import { db } from "../db";
import { and, desc, eq, gt, isNull, ne, sql } from "drizzle-orm";
import { lockFirmMembership, requireFirmOwner } from "../services/firm/ownership";
import {
  canAccessFirmClient,
  finalizeRunningFirmTimers,
  lockFirmClientAccess,
  lockFirmTimerUser,
  NR_FIRM_ID,
  resolveFirmContext,
  writeOffRunningFirmTimers,
} from "../services/firm/scope";
import { firmMfaRequirement } from "../services/security/firm-company-mfa";
import type { NewUserInput } from "./types";
import { normalizeEmail } from "./helpers";
import { DomainError } from "../errors";
import {
  scrubUnverifiedAccount,
  type UnverifiedScrubResult,
} from "../services/unverified-account-scrub";
import { lockPortalInviteEmail } from "./portal-invite-email";

function validResetToken(tokenHash: string) {
  return and(
    eq(passwordResetTokens.tokenHash, tokenHash),
    isNull(passwordResetTokens.usedAt),
    gt(passwordResetTokens.expiresAt, new Date())
  );
}

type UserTransaction = Parameters<Parameters<typeof db.transaction>[0]>[0];

/** Called with the user lock held, before removing their platform access. */
async function settleTimerOnAdminDemotion(
  tx: UserTransaction,
  actor: Pick<User, "id" | "firmRole" | "userType">
) {
  const [timer] = await tx
    .select({
      id: firmTimeEntries.id,
      firmId: firmTimeEntries.firmId,
      companyId: firmTimeEntries.companyId,
    })
    .from(firmTimeEntries)
    .where(and(eq(firmTimeEntries.userId, actor.id), eq(firmTimeEntries.status, "running")))
    .limit(1);
  if (!timer) return;

  await lockFirmClientAccess(tx, timer.companyId);
  async function canTrack(isAdmin: boolean) {
    const ctx = await resolveFirmContext({ ...actor, isAdmin }, tx);
    return (
      ctx?.isNr &&
      ctx.firmId === timer.firmId &&
      firmRoleHasPermission(ctx.role, "firm.time.track") &&
      (await canAccessFirmClient(ctx, timer.companyId, tx)) &&
      (isAdmin || !(await firmMfaRequirement([timer.companyId], actor, tx)))
    );
  }
  if (await canTrack(false)) return;

  const settle = (await canTrack(true)) ? finalizeRunningFirmTimers : writeOffRunningFirmTimers;
  await settle(tx, eq(firmTimeEntries.id, timer.id), new Date());
}

export class UserStorage {
  // Users
  async getUser(id: string): Promise<User | undefined> {
    const [user] = await db.select().from(users).where(eq(users.id, id));
    return user || undefined;
  }

  // R01-05: emails are stored lower-cased and compared case-insensitively
  // (0092 adds a unique index on lower(email)).
  async getUserByEmail(email: string): Promise<User | undefined> {
    if (typeof email !== "string" || !email.trim()) return undefined;
    const normalized = normalizeEmail(email);
    const [user] = await db
      .select()
      .from(users)
      .where(sql`lower(${users.email}) = ${normalized}`)
      .orderBy(users.createdAt)
      .limit(1);
    return user || undefined;
  }

  async createUser(insertUser: NewUserInput): Promise<User> {
    const email = normalizeEmail(insertUser.email);
    return db.transaction(async (tx) => {
      await lockPortalInviteEmail(tx, email);
      const [user] = await tx
        .insert(users)
        .values({
          ...insertUser,
          email,
          passwordHash: insertUser.passwordHash || "",
        })
        .returning();
      return user;
    });
  }

  async claimUncredentialedUser(
    user: User,
    name: string,
    passwordHash: string
  ): Promise<User | undefined> {
    const email = normalizeEmail(user.email);
    return db.transaction(async (tx) => {
      await lockPortalInviteEmail(tx, email);
      const [claimed] = await tx
        .update(users)
        .set({ name, passwordHash, passwordChangedAt: new Date() })
        .where(
          and(
            eq(users.id, user.id),
            eq(users.email, user.email),
            eq(users.passwordHash, user.passwordHash)
          )
        )
        .returning();
      return claimed;
    });
  }

  async updateUserPassword(userId: string, passwordHash: string): Promise<void> {
    await db
      .update(users)
      .set({ passwordHash, passwordChangedAt: new Date() })
      .where(eq(users.id, userId));
  }

  // Password reset tokens
  async replacePasswordResetToken(input: {
    userId: string;
    email: string;
    tokenHash: string;
    expiresAt: Date;
  }): Promise<boolean> {
    return db.transaction(async (tx) => {
      const [user] = await tx
        .select({ email: users.email })
        .from(users)
        .where(eq(users.id, input.userId))
        .for("update");
      if (!user || normalizeEmail(user.email) !== normalizeEmail(input.email)) return false;
      await tx.delete(passwordResetTokens).where(eq(passwordResetTokens.userId, input.userId));
      await tx.insert(passwordResetTokens).values({
        userId: input.userId,
        email: normalizeEmail(user.email),
        tokenHash: input.tokenHash,
        expiresAt: input.expiresAt,
      });
      return true;
    });
  }

  async findValidPasswordResetToken(
    tokenHash: string
  ): Promise<{ id: string; userId: string } | undefined> {
    const [row] = await db
      .select({ id: passwordResetTokens.id, userId: passwordResetTokens.userId })
      .from(passwordResetTokens)
      .innerJoin(users, eq(users.id, passwordResetTokens.userId))
      .where(
        and(
          validResetToken(tokenHash),
          sql`${passwordResetTokens.email} = lower(btrim(${users.email}))`
        )
      );
    return row || undefined;
  }

  async resetPasswordWithToken(
    userId: string,
    tokenHash: string,
    passwordHash: string
  ): Promise<false | { scrub: UnverifiedScrubResult | null }> {
    return db.transaction(async (tx) => {
      // Email changes and reset requests also take the user lock before touching tokens.
      const [user] = await tx
        .select({ email: users.email, emailVerified: users.emailVerified })
        .from(users)
        .where(eq(users.id, userId))
        .for("update");
      if (!user) return false;
      const [used] = await tx
        .delete(passwordResetTokens)
        .where(
          and(
            eq(passwordResetTokens.userId, userId),
            eq(passwordResetTokens.email, normalizeEmail(user.email)),
            validResetToken(tokenHash)
          )
        )
        .returning({ id: passwordResetTokens.id });
      if (!used) return false;
      let scrub: UnverifiedScrubResult | null = null;
      if (user.emailVerified) {
        // A verified account keeps its MFA, keys and memberships: a reset never bypasses MFA.
        await tx
          .update(users)
          .set({ passwordHash, passwordChangedAt: new Date() })
          .where(eq(users.id, userId));
      } else {
        // T-1068: the reset link proves the mailbox, so whatever was set up on a never-verified
        // row beforehand is removed (the same cleanup as an OAuth link), and the address is
        // now verified.
        scrub = await scrubUnverifiedAccount(tx, userId, passwordHash);
        await tx
          .update(users)
          .set({ emailVerified: true, emailVerifiedAt: new Date() })
          .where(eq(users.id, userId));
      }
      await tx.delete(passwordResetTokens).where(eq(passwordResetTokens.userId, userId));
      return { scrub };
    });
  }

  // Admin Stats
  async getAllUsers(): Promise<User[]> {
    return await db.select().from(users).orderBy(desc(users.createdAt));
  }

  async getAllCompanies(): Promise<Company[]> {
    return await db
      .select()
      .from(companies)
      .where(isNull(companies.deletedAt))
      .orderBy(desc(companies.createdAt));
  }

  // Admin User Management
  async updateUser(
    id: string,
    data: { name?: string; email?: string; isAdmin?: boolean }
  ): Promise<User> {
    const patch = data.email !== undefined ? { ...data, email: normalizeEmail(data.email) } : data;
    if (data.isAdmin === undefined && data.email === undefined) {
      const [user] = await db.update(users).set(patch).where(eq(users.id, id)).returning();
      return user;
    }

    return db.transaction(async (tx) => {
      if (patch.email !== undefined) await lockPortalInviteEmail(tx, patch.email);
      await lockFirmTimerUser(tx, id);
      const [current] = await tx
        .select({
          id: users.id,
          firmRole: users.firmRole,
          isAdmin: users.isAdmin,
          userType: users.userType,
        })
        .from(users)
        .where(eq(users.id, id));
      // A person may own several practices (B1): every one of them keeps its owner invariant.
      const ownedFirms = current
        ? await tx
            .select({ firmId: firmMembers.firmId })
            .from(firmMembers)
            .where(
              and(
                eq(firmMembers.userId, id),
                eq(firmMembers.role, "firm_owner"),
                ne(firmMembers.firmId, NR_FIRM_ID)
              )
            )
            .orderBy(firmMembers.firmId)
        : [];
      if (ownedFirms.length && !isFirmRole(current.firmRole)) {
        for (const { firmId } of ownedFirms) {
          // Platform admins act for NR, so promotion removes this owner's access to their firm.
          await lockFirmMembership(tx, firmId);
          if (!current.isAdmin && data.isAdmin) {
            await requireFirmOwner(tx, firmId, id);
          }
        }
      }
      if (current?.isAdmin && data.isAdmin === false) {
        await settleTimerOnAdminDemotion(tx, current);
      }
      if (patch.email !== undefined) {
        const [account] = await tx
          .select({ email: users.email })
          .from(users)
          .where(eq(users.id, id))
          .for("update");
        if (account && normalizeEmail(account.email) !== patch.email) {
          const [binding] = await tx
            .select({ id: customerPortalAccounts.id })
            .from(customerPortalAccounts)
            .where(
              and(eq(customerPortalAccounts.userId, id), isNull(customerPortalAccounts.revokedAt))
            )
            .limit(1);
          if (binding)
            throw new DomainError(
              "PORTAL_ACCOUNT_EMAIL_CHANGE_BLOCKED",
              409,
              undefined,
              "Revoke the user's active portal access before changing their email"
            );
          await tx.delete(emailVerificationTokens).where(eq(emailVerificationTokens.userId, id));
          await tx.delete(passwordResetTokens).where(eq(passwordResetTokens.userId, id));
          Object.assign(patch, { emailVerified: false, emailVerifiedAt: null });
        }
      }
      const [user] = await tx.update(users).set(patch).where(eq(users.id, id)).returning();
      return user;
    });
  }

  async deleteUser(id: string): Promise<void> {
    await db.transaction(async (tx) => {
      await lockFirmTimerUser(tx, id);
      const [user] = await tx
        .select({ firmRole: users.firmRole })
        .from(users)
        .where(eq(users.id, id))
        .limit(1);
      if (!user) return;

      const ownedFirmIds: string[] = [];
      if (isFirmRole(user.firmRole)) {
        if (user.firmRole === "firm_owner") ownedFirmIds.push(NR_FIRM_ID);
      } else {
        const owned = await tx
          .select({ firmId: firmMembers.firmId })
          .from(firmMembers)
          .where(and(eq(firmMembers.userId, id), eq(firmMembers.role, "firm_owner")))
          .orderBy(firmMembers.firmId);
        ownedFirmIds.push(...owned.map((row) => row.firmId));
      }
      for (const ownedFirmId of ownedFirmIds) {
        await lockFirmMembership(tx, ownedFirmId);
        await requireFirmOwner(tx, ownedFirmId, id);
      }
      await tx.delete(users).where(eq(users.id, id));
    });
  }

  // User type management
  async updateUserType(id: string, userType: string): Promise<User> {
    const [user] = await db.update(users).set({ userType }).where(eq(users.id, id)).returning();
    return user;
  }

  async getUsersByType(userType: string): Promise<User[]> {
    return await db
      .select()
      .from(users)
      .where(eq(users.userType, userType))
      .orderBy(desc(users.createdAt));
  }

  async getClientCompanies(): Promise<Company[]> {
    return await db
      .select()
      .from(companies)
      .where(and(eq(companies.companyType, "client"), isNull(companies.deletedAt)))
      .orderBy(desc(companies.createdAt));
  }

  async getCustomerCompanies(): Promise<Company[]> {
    return await db
      .select()
      .from(companies)
      .where(and(eq(companies.companyType, "customer"), isNull(companies.deletedAt)))
      .orderBy(desc(companies.createdAt));
  }
}
