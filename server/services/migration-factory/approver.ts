/** How a user reaches a company as firm staff; any one of these disqualifies an approver. */
export interface FirmStaffEvidence {
  hasFirmRole: boolean;
  isPlatformAdmin: boolean;
  isFirmMember: boolean;
  hasAssignment: boolean;
  hasFirmGrant: boolean;
}

/** The first route by which the user is firm staff for the company, or null for a client user. */
export function firmStaffRoute(e: FirmStaffEvidence): string | null {
  if (e.hasFirmRole) return "firm_role";
  if (e.isPlatformAdmin) return "platform_admin";
  if (e.isFirmMember) return "firm_member";
  if (e.hasAssignment) return "staff_assignment";
  if (e.hasFirmGrant) return "firm_grant";
  return null;
}
