/**
 * T-391: the server refuses to weaken an existing period lock (409 PERIOD_LOCK_WEAKENING), so the
 * lock dialog starts from the period's current lock type instead of always offering "soft".
 */
export interface LockDefaultRecord {
  periodEnd: string;
  status: string;
  lockType?: "soft" | "hard";
}

export function defaultLockType(
  history: readonly LockDefaultRecord[] | undefined,
  periodEnd: string
): "soft" | "hard" {
  const existing = history?.find(
    (record) => record.status === "locked" && String(record.periodEnd).slice(0, 10) === periodEnd
  );
  return existing?.lockType ?? "soft";
}
