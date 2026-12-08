// T-760: a client who linked the firm at "view" level keeps the workpaper readable but not editable.
// T-779: every other control is gated on what the firm member's role can really do on that link.
import { companyRoleForLink } from "@shared/access";
import { roleHasPermission, type Permission } from "@shared/permissions";

/** True when the caller firm's link to this client is view-only (writes are refused by the server). */
export function isWorkpaperReadOnly(accessLevel: string | null | undefined): boolean {
  return accessLevel === "view";
}

/**
 * Whether a firm member may use a workpaper control that needs `permission` on this client's link.
 * Mirrors the server (assertFirmLinkAllowsWrite): the firm role mapped to a company role, capped
 * at the link level. Unknown role or no link in force allows (the server still decides).
 */
export function workpaperLinkCan(
  firmRole: string | null | undefined,
  accessLevel: string | null | undefined,
  permission: Permission
): boolean {
  if (!accessLevel) return true;
  if (!firmRole) return true;
  if (!["firm_owner", "firm_admin", "preparer", "reviewer", "viewer"].includes(firmRole))
    return true;
  return roleHasPermission(
    companyRoleForLink(firmRole as Parameters<typeof companyRoleForLink>[0], accessLevel),
    permission
  );
}
