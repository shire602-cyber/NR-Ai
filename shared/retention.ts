/** Client copy of the FTA 5-year retention rule in server/services/retention.service.ts (kept equal by tests/unit/t1119-receipt-delete-hidden.test.ts). */
export const RETENTION_YEARS = 5;

export function computeRetentionExpiry(createdAt: Date | string): Date {
  const d = new Date(createdAt);
  d.setFullYear(d.getFullYear() + RETENTION_YEARS);
  return d;
}
