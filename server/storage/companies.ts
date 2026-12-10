// DatabaseStorage part: Companies, company users, team management and company access.
// Domain classes are chained with `extends` and composed into DatabaseStorage in
// server/storage.ts (R20-09); import `storage` from "./storage", not these classes.

import {
  companies,
  companyUsers,
  journalEntries,
  users,
  type Company,
  type CompanyUser,
  type InsertCompany,
  type InsertCompanyUser,
} from "@shared/schema";
import {
  NR_FIRM_ID,
  accessibleClientCondition,
  canAccessFirmClient,
  firmGrantCeiling,
  firmGrantOutOfForce,
  linkInForceSql,
  hasFirmCreatedCompanyMembership,
  reconcileCompanyMembershipOrigin,
  lockFirmClientAccess,
  lockFirmTimerUser,
  resolveFirmContext,
  settleClientTimersAtAccessLoss,
  type FirmContext,
} from "../services/firm/scope";
import { updateCompanyWithApprovalScope } from "../services/einvoice/appointment-scope";
import { db, type AppDatabase } from "../db";
import { DomainError } from "../errors";
import { and, eq, isNull, ne, sql } from "drizzle-orm";
import { isScopedIdPair, scopedGet } from "../tenancy";
import { UserStorage } from "./users";
import type { CompanyMemberWithUser } from "./types";
import { capCompanyRoleAtLevel, firmRoleHasPermission } from "@shared/access";

const companyMemberUserColumns = {
  id: users.id,
  email: users.email,
  name: users.name,
  userType: users.userType,
  avatarUrl: users.avatarUrl,
  emailVerified: users.emailVerified,
  lastLoginAt: users.lastLoginAt,
  createdAt: users.createdAt,
};

/** users.user_type of a customer-portal login (never a company member). */
const PORTAL_USER_TYPE = "client_portal";

export class CompanyStorage extends UserStorage {
  // Companies
  async getCompany(id: string): Promise<Company | undefined> {
    const [company] = await db
      .select()
      .from(companies)
      .where(and(eq(companies.id, id), isNull(companies.deletedAt)));
    return company || undefined;
  }

  async ownerHasCompanyNamed(
    userId: string,
    name: string,
    excludeCompanyId?: string
  ): Promise<boolean> {
    // Company names are unique per owner (case-insensitive), never across tenants (R14-09).
    const rows = await db
      .select({ id: companies.id })
      .from(companies)
      .innerJoin(companyUsers, eq(companyUsers.companyId, companies.id))
      .where(
        and(
          eq(companyUsers.userId, userId),
          eq(companyUsers.role, "owner"),
          isNull(companies.deletedAt),
          sql`lower(btrim(${companies.name})) = lower(btrim(${name}))`,
          excludeCompanyId ? sql`${companies.id} <> ${excludeCompanyId}` : sql`true`
        )
      )
      .limit(1);
    return rows.length > 0;
  }

  async companyHasPostedJournal(companyId: string): Promise<boolean> {
    const rows = await db
      .select({ id: journalEntries.id })
      .from(journalEntries)
      .where(and(eq(journalEntries.companyId, companyId), eq(journalEntries.status, "posted")))
      .limit(1);
    return rows.length > 0;
  }

  async getCompanyByName(name: string): Promise<Company | undefined> {
    const [company] = await db
      .select()
      .from(companies)
      .where(and(eq(companies.name, name), isNull(companies.deletedAt)));
    return company || undefined;
  }

  async getCompaniesByUserId(userId: string): Promise<Company[]> {
    const results = await db
      .select()
      .from(companies)
      .innerJoin(companyUsers, eq(companies.id, companyUsers.companyId))
      .innerJoin(users, eq(users.id, companyUsers.userId))
      .where(
        and(
          eq(companyUsers.userId, userId),
          isNull(companies.deletedAt),
          // Portal customers are never company members (see PORTAL_USER_TYPE).
          ne(users.userType, PORTAL_USER_TYPE),
          sql`not ${firmGrantOutOfForce()}`
        )
      );

    return results.map((r) => r.companies);
  }

  /** The user's membership role per company id (direct memberships only). */
  async getCompanyRolesByUserId(userId: string): Promise<Record<string, string>> {
    const rows = await db
      .select({ companyId: companyUsers.companyId, role: companyUsers.role })
      .from(companyUsers)
      .innerJoin(users, eq(users.id, companyUsers.userId))
      .where(
        and(
          eq(companyUsers.userId, userId),
          ne(users.userType, PORTAL_USER_TYPE),
          sql`not ${firmGrantOutOfForce()}`
        )
      );
    const out: Record<string, string> = {};
    for (const r of rows) out[r.companyId] = r.role;
    return out;
  }

  async createCompany(
    insertCompany: InsertCompany,
    exec: Pick<AppDatabase, "insert"> = db
  ): Promise<Company> {
    const [company] = await exec.insert(companies).values(insertCompany).returning();
    return company;
  }

  async updateCompany(id: string, data: Partial<InsertCompany>): Promise<Company> {
    await this.assertFiscalYearStartUnlocked(id, data.fiscalYearStartMonth);
    return updateCompanyWithApprovalScope(id, data);
  }

  /**
   * T-1074B: a closed fiscal year was cut from the old start month, so a new month would let a
   * later close overlap it. Refuse the change (single choke point for every company update
   * route) until the closed year is reopened. Re-sending the current month is a no-op.
   */
  private async assertFiscalYearStartUnlocked(
    companyId: string,
    nextMonth: number | null | undefined
  ): Promise<void> {
    if (nextMonth === undefined || nextMonth === null) return;
    const [row] = await db
      .select({ month: companies.fiscalYearStartMonth })
      .from(companies)
      .where(eq(companies.id, companyId));
    if (!row || row.month === nextMonth) return;
    const closed = await db.execute(
      sql`SELECT 1 FROM fiscal_year_closes WHERE company_id = ${companyId} AND status = 'closed' LIMIT 1`
    );
    const rows = Array.isArray(closed) ? closed : ((closed as { rows?: unknown[] }).rows ?? []);
    if (rows.length > 0) {
      throw new DomainError(
        "FISCAL_YEAR_START_LOCKED",
        409,
        { currentFiscalYearStartMonth: row.month },
        "The fiscal year start month cannot be changed while a fiscal year is closed. Reopen the closed year first (Month-end close, then Reopen), then change it."
      );
    }
  }

  // Company Users
  async createCompanyUser(insertCompanyUser: InsertCompanyUser): Promise<CompanyUser> {
    const [companyUser] = await db.insert(companyUsers).values(insertCompanyUser).returning();
    return companyUser;
  }

  async getUserRole(
    companyId: string,
    userId: string,
    tx?: Pick<AppDatabase, "select">
  ): Promise<CompanyUser | undefined> {
    // A `client_portal` user is a customer, never a member: a stray company_users row grants
    // nothing. This is the single choke point for hasCompanyAccess and the RBAC role lookup.
    // With `tx` the read runs on the caller's transaction connection (never a second pool read).
    const [row] = await (tx ?? db)
      .select({ companyUser: companyUsers, ceiling: firmGrantCeiling() })
      .from(companyUsers)
      .innerJoin(users, eq(users.id, companyUsers.userId))
      .where(
        and(
          eq(companyUsers.companyId, companyId),
          eq(companyUsers.userId, userId),
          ne(users.userType, PORTAL_USER_TYPE),
          // B1: a practice grant outside its link window is no membership at all.
          sql`not ${firmGrantOutOfForce()}`
        )
      );
    if (!row) return undefined;
    // B1: never trust the stored role of a practice-created row; the link level is the ceiling.
    return row.ceiling
      ? { ...row.companyUser, role: capCompanyRoleAtLevel(row.companyUser.role, row.ceiling) }
      : row.companyUser;
  }

  /**
   * In-force owner user ids of a company (T-361 send gate). Empty when it has none.
   * A `client_portal` user is a customer, never an owner, and a practice-created membership is
   * capped by its link level (accountant at most, see `capCompanyRoleAtLevel`), so a stored
   * `owner` role on one never counts: only a direct membership can be the company owner.
   */
  async getCompanyOwnerUserIds(companyId: string): Promise<string[]> {
    const rows = await db
      .select({ userId: companyUsers.userId, ceiling: firmGrantCeiling() })
      .from(companyUsers)
      .innerJoin(users, eq(users.id, companyUsers.userId))
      .where(
        and(
          eq(companyUsers.companyId, companyId),
          eq(companyUsers.role, "owner"),
          ne(users.userType, PORTAL_USER_TYPE),
          sql`not ${firmGrantOutOfForce()}`
        )
      )
      .orderBy(companyUsers.userId);
    return rows.filter((r) => !r.ceiling).map((r) => r.userId);
  }

  /**
   * In-force, non-portal members of a company in a stable order (oldest membership first, then
   * id), each with its practice link ceiling (null for a direct membership). Shared by the two
   * actor resolvers below so they differ only in what they accept.
   */
  private async listInForceMembers(
    companyId: string
  ): Promise<{ userId: string; role: string; ceiling: string | null }[]> {
    return db
      .select({
        userId: companyUsers.userId,
        role: companyUsers.role,
        ceiling: firmGrantCeiling(),
      })
      .from(companyUsers)
      .innerJoin(users, eq(users.id, companyUsers.userId))
      .where(
        and(
          eq(companyUsers.companyId, companyId),
          ne(users.userType, PORTAL_USER_TYPE),
          sql`not ${firmGrantOutOfForce()}`
        )
      )
      .orderBy(companyUsers.createdAt, companyUsers.id);
  }

  /**
   * The account the scheduled-send verification gate holds responsible when a company has no
   * in-force direct owner (T-430): a direct (not practice-created) member, owner role first;
   * else the oldest in-force practice-linked member, so their verification is still checked
   * rather than skipped; else null ("nobody to hold responsible"). Never a firm owner and
   * never a portal user. Practice staff are never treated as owners here (see
   * `getCompanyOwnerUserIds`).
   */
  async resolveCompanySendGateUserId(companyId: string): Promise<string | null> {
    const members = await this.listInForceMembers(companyId);
    const direct = members.filter((m) => !m.ceiling);
    return (direct.find((m) => m.role === "owner") ?? direct[0] ?? members[0])?.userId ?? null;
  }

  /**
   * Resolve a valid actor user id for a company — used wherever a system /
   * automated action (AI auto-post, scheduled jobs) must satisfy a created_by
   * FK. Order: a direct owner, any other direct member, any in-force practice-linked member,
   * then (firm-client companies, which have no company_users rows) a firm owner. A
   * `client_portal` user is never an actor. This is for attribution only; the verification
   * gate uses `resolveCompanySendGateUserId` instead.
   */
  async resolveCompanyActorUserId(companyId: string): Promise<string | null> {
    const members = await this.listInForceMembers(companyId);
    const direct = members.filter((m) => !m.ceiling);
    const picked = direct.find((m) => m.role === "owner") ?? direct[0] ?? members[0];
    if (picked?.userId) return picked.userId;

    // Firm-client company: an NR firm owner can act for it, but only while the company has an
    // in-force NR link (a revoked or expired link, or another firm's client, never qualifies).
    const company = await this.getCompany(companyId);
    if (company?.companyType === "client") {
      const [firmOwner] = await db
        .select({ id: users.id })
        .from(users)
        .where(
          and(
            eq(users.firmRole, "firm_owner"),
            sql`exists (select 1 from firm_client_links nl where nl.firm_id = ${NR_FIRM_ID}
              and nl.company_id = ${companyId} and ${linkInForceSql("nl")})`
          )
        )
        .orderBy(users.createdAt, users.id)
        .limit(1);
      if (firmOwner?.id) return firmOwner.id;
    }
    return null;
  }

  async hasCompanyAccess(
    userId: string,
    companyId: string,
    firmRole?: string | null
  ): Promise<boolean> {
    // Direct company_users membership (includes firm grants, W5-D).
    if (await this.getUserRole(companyId, userId)) return true;

    // Look up firm role if caller didn't pass it. This makes all existing
    // call sites firm-aware without per-route changes.
    let role: string | null = firmRole ?? null;
    if (firmRole === undefined) {
      const [u] = await db
        .select({ firmRole: users.firmRole })
        .from(users)
        .where(eq(users.id, userId))
        .limit(1);
      role = u?.firmRole ?? null;
    }

    // Legacy NR bypass roles only; preparer / reviewer / viewer and staff of
    // other firms reach client books through company_users grants.
    if (role !== "firm_owner" && role !== "firm_admin") return false;

    // firm_owner: any client of the NR firm. firm_admin: assigned NR clients.
    // A revoked link or another firm's client is never reachable (R15-12).
    return canAccessFirmClient(
      { firmId: NR_FIRM_ID, isNr: true, role, userId, platformAdmin: false },
      companyId
    );
  }

  async getAccessibleCompanies(
    userId: string,
    firmRole?: string | null,
    isAdmin = false
  ): Promise<Company[]> {
    const direct = await this.getCompaniesByUserId(userId);

    if (!isAdmin && firmRole !== "firm_owner" && firmRole !== "firm_admin") {
      return direct;
    }

    // Add firm-accessible client companies (not already in direct list).
    const directIds = new Set(direct.map((c) => c.id));

    const ctx: FirmContext =
      firmRole === "firm_owner" || firmRole === "firm_admin"
        ? { firmId: NR_FIRM_ID, isNr: true, role: firmRole, userId, platformAdmin: false }
        : { firmId: NR_FIRM_ID, isNr: true, role: "firm_owner", userId, platformAdmin: true };
    const firmCompanies: Company[] = await db
      .select()
      .from(companies)
      .where(accessibleClientCondition(ctx));

    const merged = [...direct];
    for (const c of firmCompanies) {
      if (!directIds.has(c.id)) merged.push(c);
    }
    return merged;
  }

  async getCompanyUsersByCompanyId(companyId: string): Promise<CompanyUser[]> {
    return await db.select().from(companyUsers).where(eq(companyUsers.companyId, companyId));
  }

  // Team Management
  // R01-01: membership writes are always scoped by (membership id, company id);
  // a membership of another company is "not found".
  async updateCompanyUser(
    companyId: string,
    id: string,
    data: Pick<Partial<InsertCompanyUser>, "role">,
    tx?: Pick<AppDatabase, "select" | "update">
  ): Promise<CompanyUser | undefined> {
    if (!isScopedIdPair(companyId, id)) return undefined;
    if (data.role === undefined) return scopedGet(companyUsers, companyId, id);
    if (!tx) return db.transaction((conn) => this.updateCompanyUser(companyId, id, data, conn));
    const scope = and(eq(companyUsers.companyId, companyId), eq(companyUsers.id, id));
    const [member] = await tx
      .select({ userId: companyUsers.userId })
      .from(companyUsers)
      .where(scope);
    if (!member) return undefined;
    await tx.select({ id: users.id }).from(users).where(eq(users.id, member.userId)).for("update");
    await reconcileCompanyMembershipOrigin(companyId, member.userId, tx);
    if (
      data.role === "owner" &&
      (await hasFirmCreatedCompanyMembership(companyId, member.userId, tx))
    ) {
      throw new DomainError("ROLE_NOT_GRANTABLE", 403);
    }
    if (data.role === "approver" || data.role === "employee") {
      // T-430: neither role is comparable with the link ceiling, so a practice-created
      // membership cannot hold them (same origin test as the owner check above).
      if (await hasFirmCreatedCompanyMembership(companyId, member.userId, tx)) {
        throw new DomainError("ROLE_NOT_GRANTABLE", 422);
      }
    }
    const [updated] = await tx.update(companyUsers).set(data).where(scope).returning();
    return updated;
  }

  async deleteCompanyUser(
    companyId: string,
    id: string,
    tx?: Pick<AppDatabase, "select" | "delete">
  ): Promise<boolean> {
    if (!isScopedIdPair(companyId, id)) return false;
    if (!tx) return db.transaction((conn) => this.deleteCompanyUser(companyId, id, conn));
    const scope = and(eq(companyUsers.companyId, companyId), eq(companyUsers.id, id));
    const [member] = await tx
      .select({ userId: companyUsers.userId })
      .from(companyUsers)
      .where(scope);
    if (!member) return false;
    await tx.select({ id: users.id }).from(users).where(eq(users.id, member.userId)).for("update");
    const [removed] = await tx.delete(companyUsers).where(scope).returning({ id: companyUsers.id });
    return !!removed;
  }

  async getCompanyUser(companyId: string, id: string): Promise<CompanyUser | undefined> {
    return scopedGet(companyUsers, companyId, id);
  }

  // PR-62 port: the joined user is a PUBLIC projection. Firm and admin client screens send
  // this list straight to the browser, so password_hash, token_version and the MFA flags
  // must never be selected here.
  async getCompanyUserWithUser(companyId: string): Promise<CompanyMemberWithUser[]> {
    const results = await db
      .select({ member: companyUsers, user: companyMemberUserColumns })
      .from(companyUsers)
      .innerJoin(users, eq(companyUsers.userId, users.id))
      .where(eq(companyUsers.companyId, companyId));

    return results.map((r) => ({ ...r.member, user: r.user }));
  }

  // Admin Company Management
  async deleteCompany(
    id: string,
    firmActor?: Pick<FirmContext, "userId" | "firmId">
  ): Promise<Date | null> {
    return db.transaction(async (tx) => {
      if (firmActor) await lockFirmTimerUser(tx, firmActor.userId);
      await lockFirmClientAccess(tx, id);
      const [active] = await tx
        .select({ companyType: companies.companyType })
        .from(companies)
        .where(and(eq(companies.id, id), isNull(companies.deletedAt)));
      if (!active) return null;
      if (firmActor) {
        const current = await resolveFirmContext({ id: firmActor.userId }, tx, firmActor.firmId);
        if (
          active.companyType !== "client" ||
          current?.firmId !== firmActor.firmId ||
          !firmRoleHasPermission(current.role, "firm.clients.archive") ||
          !(await canAccessFirmClient(current, id, tx))
        ) {
          return null;
        }
      }
      const archivedAt = new Date();
      await settleClientTimersAtAccessLoss(tx, id, archivedAt);
      await tx
        .update(companies)
        .set({ deletedAt: archivedAt, isActive: false })
        .where(eq(companies.id, id));
      return archivedAt;
    });
  }
}
