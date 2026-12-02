// The Reports audit trail reads the most recent activity events only.

/** Page size requested from `/activity-logs`; a response of this length may be truncated. */
export const ACTIVITY_LOG_REPORT_CAP = 200;

export function activityLogsCapped(loadedCount: number): boolean {
  return loadedCount >= ACTIVITY_LOG_REPORT_CAP;
}
