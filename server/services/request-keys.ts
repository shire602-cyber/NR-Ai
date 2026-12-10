/**
 * T-1099: repeat-save keys for in-app postings (payments, receipts, cash sales, credit-note drafts,
 * stock movements). A save may carry an `Idempotency-Key` header. Under the key, the first request
 * posts and records a row in `request_keys` in the SAME transaction (it commits or rolls back with the
 * posting); a repeat with the same content returns the first result rebuilt from its ids, a repeat
 * with different content is refused, and no second posting is made. Without the header nothing here runs.
 *
 * A key belongs to one company AND user. The row holds a hash of (operation, target record, canonical
 * parsed body) and the ids of what was created; never request content. Order in a handler: sign-in,
 * company access, role and trial checks first; then `peekRequestKey` (before balance/status/period
 * checks, which a faithful retry would otherwise fail); inside the posting transaction
 * `claimRequestKey` takes the advisory lock as the first statement and looks the key up again, and
 * that lookup decides. Keys last 72 hours and are pruned in small batches on write.
 */
import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import type { Request, Response } from "express";
import { db } from "../db";
import { DomainError } from "../errors";

type Queryable = typeof db;

export const REQUEST_KEY_HEADER = "Idempotency-Key";
const KEY_RE = /^[A-Za-z0-9_-]{8,128}$/;
const KEY_TTL_HOURS = 72;
const PRUNE_BATCH = 20;

export interface RequestKeyScope {
  companyId: string;
  userId: string;
  key: string;
  operation: string;
  hash: string;
}

/** The result of the first request: ids only. */
export type RequestKeyResult = Record<string, string | string[] | null>;

/** The key from the header, null when absent; a present but malformed key is a 400. */
export function requestKeyOf(req: Request): string | null {
  const raw = req.get(REQUEST_KEY_HEADER);
  if (raw === undefined) return null;
  const key = raw.trim();
  if (!KEY_RE.test(key)) {
    throw new DomainError(
      "INVALID_REQUEST_KEY",
      400,
      undefined,
      "Idempotency-Key must be 8-128 characters: letters, digits, _ and -"
    );
  }
  return key;
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (value && typeof value === "object" && !(value instanceof Date)) {
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>)
        .filter(([, v]) => v !== undefined)
        .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
        .map(([k, v]) => [k, canonical(v)])
    );
  }
  return value;
}

/** Hash of the operation, the target record and the whole parsed body in a canonical form. */
export function requestHash(operation: string, target: string, body: unknown): string {
  return createHash("sha256")
    .update(JSON.stringify(canonical({ operation, target, body })))
    .digest("hex");
}

export function requestScope(
  req: Request,
  args: { companyId: string; userId: string; operation: string; target: string; body: unknown }
): RequestKeyScope | null {
  const key = requestKeyOf(req);
  if (!key) return null;
  return {
    companyId: args.companyId,
    userId: args.userId,
    key,
    operation: args.operation,
    hash: requestHash(args.operation, args.target, args.body),
  };
}

async function findRow(q: Queryable, scope: RequestKeyScope): Promise<RequestKeyResult | null> {
  const { rows } = await q.execute<{ request_hash: string; result: RequestKeyResult }>(sql`
    SELECT request_hash, result FROM request_keys
     WHERE company_id = ${scope.companyId} AND user_id = ${scope.userId} AND key = ${scope.key}
       AND created_at >= now() - make_interval(hours => ${KEY_TTL_HOURS})
     LIMIT 1`);
  const row = rows[0];
  if (!row) return null;
  if (row.request_hash !== scope.hash) {
    throw new DomainError(
      "REQUEST_KEY_REUSED",
      409,
      undefined,
      "An earlier save from this form already went through. Check the list before saving again. To save something new, close and reopen the form."
    );
  }
  return row.result ?? {};
}

/** Lookup outside the posting transaction, before the balance/status/period checks. */
export async function peekRequestKey(scope: RequestKeyScope): Promise<RequestKeyResult | null> {
  return findRow(db, scope);
}

/** First statement of the posting transaction: serialise on the key, then look it up. */
export async function claimRequestKey(
  tx: Queryable,
  scope: RequestKeyScope
): Promise<RequestKeyResult | null> {
  await tx.execute(
    sql`SELECT pg_advisory_xact_lock(hashtext(${scope.companyId}), hashtext(${"req:" + scope.userId + ":" + scope.key}))`
  );
  return findRow(tx, scope);
}

/** Record the key with the ids of what was created, in the posting transaction. */
export async function storeRequestKey(
  tx: Queryable,
  scope: RequestKeyScope,
  result: RequestKeyResult
): Promise<void> {
  // An expired row with this key (not yet pruned) would collide with the unique index.
  await tx.execute(sql`
    DELETE FROM request_keys
     WHERE company_id = ${scope.companyId} AND user_id = ${scope.userId} AND key = ${scope.key}`);
  await tx.execute(sql`
    INSERT INTO request_keys (company_id, user_id, key, operation, request_hash, result)
         VALUES (${scope.companyId}, ${scope.userId}, ${scope.key}, ${scope.operation},
                 ${scope.hash}, ${JSON.stringify(result)}::jsonb)`);
  // Small bounded prune that skips rows another transaction holds, so it never blocks anyone.
  await tx.execute(sql`
    DELETE FROM request_keys WHERE id IN (
      SELECT id FROM request_keys
       WHERE created_at < now() - make_interval(hours => ${KEY_TTL_HOURS})
       ORDER BY created_at LIMIT ${PRUNE_BATCH} FOR UPDATE SKIP LOCKED)`);
}

/**
 * Thrown inside a posting transaction when the key was already used with the same content: the
 * transaction rolls back (nothing was written) and the caller answers with the stored result.
 */
export class RequestKeyReplay extends Error {
  constructor(public readonly result: RequestKeyResult) {
    super("Request key replay");
    this.name = "RequestKeyReplay";
  }
}

/** A stored result whose record was voided, reversed or deleted: refused, never posted again. */
export function requestResultGone(): DomainError {
  return new DomainError(
    "REQUEST_RESULT_GONE",
    409,
    undefined,
    "An earlier save from this form went through but was since voided or deleted. Check the list before saving again. To save something new, close and reopen the form."
  );
}

/** Mark a response as the stored result of an earlier request under the same key. */
export function markReplayed(res: Response): void {
  res.setHeader("Idempotent-Replayed", "true");
}
