import {
  COMPANY_ROLES,
  type CompanyRole,
  isJournalApproverRole,
  normalizeCompanyRole,
  roleHasPermission,
} from "@shared/permissions";

export type ApprovalKind = "journal" | "bill" | "purchase_order" | "expense_claim";

export const MIN_APPROVERS = 2;

export function approverRoles(kind: ApprovalKind, requiredRole?: string | null): CompanyRole[] {
  if (kind === "journal") {
    return COMPANY_ROLES.filter((role) => isJournalApproverRole(role));
  }
  const normalizedRequired =
    requiredRole && requiredRole.trim() !== "" ? normalizeCompanyRole(requiredRole) : null;
  return COMPANY_ROLES.filter((role) => {
    if (!roleHasPermission(role, "documents.approve")) return false;
    if (normalizedRequired !== null) {
      return role === "owner" || role === normalizedRequired;
    }
    return true;
  });
}

export function countApprovers(
  members: readonly { userId: string; role: string }[],
  kind: ApprovalKind,
  requiredRole?: string | null
): number {
  const allowed = new Set<CompanyRole>(approverRoles(kind, requiredRole));
  const eligible = new Set<string>();
  for (const member of members) {
    if (allowed.has(normalizeCompanyRole(member.role))) {
      eligible.add(member.userId);
    }
  }
  return eligible.size;
}
