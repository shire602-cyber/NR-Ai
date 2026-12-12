import { computeRetentionExpiry } from "@shared/retention";

/**
 * The server refuses to delete a posted receipt, and any receipt inside the 5-year retention
 * window (created + 5 years, as in retention.service.ts); the Delete action is hidden for both.
 */
export function canDeleteReceipt(receipt: { posted?: boolean; createdAt?: string | Date | null }) {
  if (receipt.posted || !receipt.createdAt) return false;
  return computeRetentionExpiry(receipt.createdAt).getTime() <= Date.now();
}
