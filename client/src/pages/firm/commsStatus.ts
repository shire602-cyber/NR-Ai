/** Catalog key and badge variant for a client_communications status (T-385). */
export type CommStatus = "queued" | "sent" | "delivered" | "read" | "failed";
export type CommBadgeVariant = "default" | "secondary" | "destructive" | "outline";

export const COMM_STATUS_KEYS: Record<CommStatus, string> = {
  queued: "firmComms.status.queued",
  sent: "firmComms.status.sent",
  delivered: "firmComms.status.delivered",
  read: "firmComms.status.read",
  failed: "firmComms.status.failed",
};

const VARIANTS: Record<CommStatus, CommBadgeVariant> = {
  queued: "outline",
  sent: "default",
  delivered: "secondary",
  read: "outline",
  failed: "destructive",
};

/** Unknown statuses (older rows, 'logged') use the generic key rather than raw text. */
export function commStatusKey(status: string): string {
  return COMM_STATUS_KEYS[status as CommStatus] ?? "firmComms.status.unknown";
}

export function commStatusVariant(status: string): CommBadgeVariant {
  return VARIANTS[status as CommStatus] ?? "outline";
}
