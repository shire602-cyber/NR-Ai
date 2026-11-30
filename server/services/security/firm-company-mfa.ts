import { sql } from "drizzle-orm";
import { db, type AppDatabase } from "../../db";
import { normalizeCompanyRole, type CompanyRole } from "../../../shared/permissions";
import { isFirmRole, isNraFirmRole } from "../../../shared/access";
import type { CompanyMfaPolicy } from "../../../shared/schema";

export function policyCoversRole(policy: CompanyMfaPolicy, role: CompanyRole | null): boolean {
  if (!role || policy === "none") return false;
  if (policy === "all") return true;
  return role === "owner" || role === "admin";
}

/**
 * Authorized firm staff bypass company RBAC by firm role, whatever membership row they hold
 * (assignment gives an "accountant" row; some have none). Coverage by firm role is additive to
 * the membership role. Under "all" every firm role is covered; under "owners_admins" NR
 * firm_owner/firm_admin count as admin-level (they hold full client access).
 */
export function policyCoversFirmStaff(
  policy: CompanyMfaPolicy | string,
  firmRole: string | null | undefined
): boolean {
  if (policy === "all") return isFirmRole(firmRole);
  return policy === "owners_admins" && isNraFirmRole(firmRole);
}

/**
 * Check an actor's enrollment for already-authorized companies. The firm role comes from the
 * caller's loaded user (req.user / the user row), the same source the company-route check uses,
 * so both enforcement points agree.
 */
export async function firmMfaRequirement(
  companyIds: string[],
  actor: { id: string; firmRole?: string | null },
  exec: Pick<AppDatabase, "execute"> = db
) {
  const userId = actor.id;
  const firmRole = actor.firmRole;
  if (!companyIds.length) return undefined;
  const { rows } = await exec.execute<{
    company_id: string;
    require_mfa: string;
    role: string | null;
  }>(sql`
    SELECT p.company_id, p.require_mfa, membership.role
    FROM company_security_policies p
    JOIN users actor ON actor.id = ${userId} AND NOT actor.mfa_enabled
    LEFT JOIN company_users membership
      ON membership.company_id = p.company_id AND membership.user_id = actor.id
    WHERE p.company_id = ANY(${sql.param(companyIds)}::uuid[]) AND p.require_mfa <> 'none'
    ORDER BY p.company_id
  `);
  const matched = rows.find(
    ({ require_mfa: policy, role }) =>
      policy === "all" ||
      (policy === "owners_admins" &&
        (policyCoversRole(policy, role ? normalizeCompanyRole(role) : null) ||
          policyCoversFirmStaff(policy, firmRole)))
  );
  return matched && { companyId: matched.company_id, policy: matched.require_mfa };
}
