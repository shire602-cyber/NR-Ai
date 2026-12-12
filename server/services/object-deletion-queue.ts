/**
 * S8 (W5-A / S5 residual): deferred object-storage deletions.
 *
 * Report delivery artifacts keep their bytes in object storage (`storage_key`). Deleting an
 * artifact row, directly or by cascade from its run or company, fires the migration-0114 trigger,
 * which queues the key in `object_storage_deletions`. The database delete never touches the
 * object store, so a slow or failing bucket can never block or roll back a delete.
 *
 * `processObjectDeletionQueue` (job "storage.objectDeletionSweep") drains the queue through
 * `fileStorage.deleteObjectOrThrow`: success removes the queue row; a failure is logged, counted
 * and retried with exponential backoff; after MAX_ATTEMPTS the row is parked as `dead` for an
 * operator to inspect.
 */
import { pool } from "../db";
import { createLogger } from "../config/logger";
import { listJobs, registerJob } from "../platform/job-registry";
import {
  deleteObjectOrThrow,
  OBJECT_DELETE_LATE_LANDING_MS,
  OBJECT_DELETE_TIMEOUT_MS,
} from "./fileStorage";

const log = createLogger("object-deletion-queue");

export const OBJECT_DELETION_MAX_ATTEMPTS = 10;

/** Minutes until the next attempt after `attempts` failures: 1, 2, 4 ... capped at one day. */
export function objectDeletionBackoffMinutes(attempts: number): number {
  return Math.min(24 * 60, 2 ** Math.max(0, attempts - 1));
}

export interface ObjectDeletionSweepResult {
  deleted: number;
  failed: number;
  dead: number;
  stillReferenced: number;
}

/**
 * T-1051: claim lease. A sweep claims up to `limit` due rows in one short statement
 * (FOR UPDATE SKIP LOCKED) and pushes each row's next_attempt_at forward by this lease; the
 * claim value itself is the ownership token. No transaction is held while storage is called.
 */
export const OBJECT_DELETION_LEASE_MS = 5 * 60 * 1000;
/** A delete may only start with this much lease left: its timeout plus a late landing. */
export const OBJECT_DELETION_MIN_LEASE_FOR_DELETE_MS =
  OBJECT_DELETE_TIMEOUT_MS + OBJECT_DELETE_LATE_LANDING_MS;

export interface ClaimedRow {
  id: string;
  storage_key: string;
  attempts: number;
  claim: string;
}

/** Test seams: the delete call and the monotonic clock. */
export const objectDeletionDeps = {
  deleteObject: deleteObjectOrThrow as (ref: string) => Promise<void>,
  nowMs: () => performance.now(),
};

/**
 * Short claim: one atomic statement. The returned deadline is measured from before the statement
 * was sent, so the local deadline never outlasts the database one. The random microsecond offset
 * makes each claim value unique even for two claims of the same row in the same clock tick.
 */
export async function claimDueObjectDeletions(
  limit: number,
  leaseMs: number
): Promise<{ rows: ClaimedRow[]; leaseDeadline: number }> {
  const claimStart = objectDeletionDeps.nowMs();
  const { rows } = (await pool.query(
    `WITH due AS (
       SELECT id FROM object_storage_deletions
        WHERE status = 'pending' AND next_attempt_at <= now()
        ORDER BY next_attempt_at
        LIMIT $1
        FOR UPDATE SKIP LOCKED
     )
     UPDATE object_storage_deletions o
        SET next_attempt_at = clock_timestamp()
              + ($2::int * interval '1 millisecond')
              + (floor(random() * 1000)::int * interval '1 microsecond')
       FROM due
      WHERE o.id = due.id
      RETURNING o.id, o.storage_key, o.attempts, o.next_attempt_at::text AS claim`,
    [limit, Math.round(leaseMs)]
  )) as { rows: ClaimedRow[] };
  return { rows, leaseDeadline: claimStart + leaseMs };
}

export async function processObjectDeletionQueue(
  opts: { limit?: number; leaseMs?: number } = {}
): Promise<ObjectDeletionSweepResult> {
  const limit = Math.max(1, Math.min(500, opts.limit ?? 100));
  const leaseMs = opts.leaseMs ?? OBJECT_DELETION_LEASE_MS;
  const result: ObjectDeletionSweepResult = { deleted: 0, failed: 0, dead: 0, stillReferenced: 0 };
  const { rows, leaseDeadline } = await claimDueObjectDeletions(limit, leaseMs);

  // Every finishing write is conditional on the claim still being ours: after the lease ran out
  // another sweep may have re-claimed the row, and a late finisher must change nothing.
  const ours = `id = $1 AND status = 'pending' AND next_attempt_at = $2::timestamp`;
  const lostClaim = (row: ClaimedRow, what: string) =>
    log.warn({ id: row.id, storageKey: row.storage_key }, `Object deletion claim lost; ${what}`);

  const leaseTooShort = () =>
    leaseDeadline - objectDeletionDeps.nowMs() < OBJECT_DELETION_MIN_LEASE_FOR_DELETE_MS;
  // Not enough lease to bound another delete: hand the rest back (only rows still ours).
  const handBack = async (rest: ClaimedRow[]) => {
    await pool.query(
      `UPDATE object_storage_deletions o SET next_attempt_at = now()
         FROM unnest($1::uuid[], $2::text[]) AS c(id, claim)
        WHERE o.id = c.id AND o.status = 'pending' AND o.next_attempt_at = c.claim::timestamp`,
      [rest.map((r) => r.id), rest.map((r) => r.claim)]
    );
  };

  for (let i = 0; i < rows.length; i += 1) {
    const row = rows[i];
    if (leaseTooShort()) {
      await handBack(rows.slice(i));
      break;
    }
    // A key still referenced by a live row (a restore re-inserted it, or a copy shares it)
    // must not be deleted: drop the queue entry and keep the object. A database error here is
    // not a storage failure: it propagates (no attempt, backoff or dead-letter) and the leased
    // rows become due again.
    const live = await pool.query(
      `SELECT 1 FROM company_report_delivery_artifacts WHERE storage_key = $1 LIMIT 1`,
      [row.storage_key]
    );
    if ((live.rowCount ?? 0) > 0) {
      const done = await pool.query(`DELETE FROM object_storage_deletions WHERE ${ours}`, [
        row.id,
        row.claim,
      ]);
      if ((done.rowCount ?? 0) > 0) result.stillReferenced += 1;
      else lostClaim(row, "key was still referenced");
      continue;
    }
    // A slow reference check must not outlast the lease: check again right before the delete.
    if (leaseTooShort()) {
      await handBack(rows.slice(i));
      break;
    }
    try {
      await objectDeletionDeps.deleteObject(row.storage_key);
      const done = await pool.query(`DELETE FROM object_storage_deletions WHERE ${ours}`, [
        row.id,
        row.claim,
      ]);
      if ((done.rowCount ?? 0) > 0) result.deleted += 1;
      else lostClaim(row, "object was deleted but the row is another sweep's");
    } catch (err) {
      const attempts = Number(row.attempts) + 1;
      const dead = attempts >= OBJECT_DELETION_MAX_ATTEMPTS;
      const message = err instanceof Error ? err.message : String(err);
      const done = await pool.query(
        `UPDATE object_storage_deletions
            SET attempts = $3, last_error = $4, status = $5,
                next_attempt_at = now() + ($6::int * interval '1 minute')
          WHERE ${ours}`,
        [
          row.id,
          row.claim,
          attempts,
          message.slice(0, 1000),
          dead ? "dead" : "pending",
          objectDeletionBackoffMinutes(attempts),
        ]
      );
      if ((done.rowCount ?? 0) === 0) {
        lostClaim(row, `failure not recorded (${message})`);
        continue;
      }
      if (dead) result.dead += 1;
      else result.failed += 1;
      log.warn(
        { id: row.id, storageKey: row.storage_key, attempts, dead, err: message },
        "Object storage deletion failed; will retry"
      );
    }
  }
  return result;
}

/** Register the sweep (every 10 minutes). Idempotent. */
export function registerObjectDeletionJob(): void {
  if (listJobs().some((j) => j.name === "storage.objectDeletionSweep")) return;
  registerJob({
    name: "storage.objectDeletionSweep",
    cron: "*/10 * * * *",
    description: "Delete queued object-storage keys (report artifacts); retry with backoff",
    run: async () => {
      const r = await processObjectDeletionQueue();
      if (r.deleted || r.failed || r.dead) log.info(r, "Object deletion sweep");
    },
  });
}
