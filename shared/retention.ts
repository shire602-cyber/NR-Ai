/** FTA-mandated retention period for financial records (5 years); shared by server and client. */
export const RETENTION_YEARS = 5;

export function computeRetentionExpiry(createdAt: Date | string): Date {
  const d = new Date(createdAt);
  d.setFullYear(d.getFullYear() + RETENTION_YEARS);
  return d;
}
