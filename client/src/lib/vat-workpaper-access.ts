// T-760: a client who linked the firm at "view" level keeps the workpaper readable but not editable.

/** True when the caller firm's link to this client is view-only (writes are refused by the server). */
export function isWorkpaperReadOnly(accessLevel: string | null | undefined): boolean {
  return accessLevel === "view";
}
