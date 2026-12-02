/**
 * API key revocation when the creator loses the right to hold keys (T-252).
 *
 * A company API key acts as its creator. It may only work while the creator is still an in-force
 * member of the key's company with a role that may create keys (`settings.company`, the same
 * permission the create route requires). This module holds that predicate, the revoke statement
 * (same columns as DELETE /api/api-keys/:id) and the audit row the route writes.
 */
import { sql } from "drizzle-orm";
import type { Request } from "express";
import type { LedgerTx } from "../ledger/types";
import { roleHasPermission } from "../../shared/permissions";
import { membershipInForceRaw } from "./firm/link-window";
import { pq } from "./connectors/pq";
import { recordAudit } from "./audit.service";

/** The permission POST /api/companies/:companyId/api-keys requires. */
export const API_KEY_HOLDER_PERMISSION = "settings.company" as const;

/** True when `role` may create (and therefore keep) company API keys. */
export function roleMayHoldApiKeys(role: string | null | undefined): boolean {
  return roleHasPermission(role, API_KEY_HOLDER_PERMISSION);
}

/** Does the key's creator still belong to the company with a role that may hold keys? */
export async function creatorMayHoldApiKey(
  companyId: string,
  creatorId: string | null | undefined
): Promise<boolean> {
  if (!creatorId) return false;
  const { rows } = await pq<{ role: string }>(
    `SELECT cu.role FROM company_users cu
      WHERE cu.company_id = $1 AND cu.user_id = $2 AND ${membershipInForceRaw("cu")}`,
    [companyId, creatorId]
  );
  return rows.some((r) => roleMayHoldApiKeys(r.role));
}

interface RevokedKey {
  id: string;
  name: string;
}

/**
 * Revoke live keys created by `creatorId` in `companyId` (or only `keyId`). The row is kept; it can
 * never authenticate again. Writes the same `api_key.revoke` audit entry as the revoke route.
 */
export async function revokeApiKeysOfCreator(input: {
  companyId: string;
  creatorId: string;
  keyId?: string;
  actorId?: string | null;
  reason: string;
  req?: Request;
  tx?: LedgerTx;
}): Promise<RevokedKey[]> {
  const { companyId, creatorId, keyId, tx } = input;
  const text = `UPDATE api_keys SET is_active = false, revoked_at = COALESCE(revoked_at, now())
      WHERE company_id = $1 AND created_by = $2 AND revoked_at IS NULL
        AND ($3::uuid IS NULL OR id = $3::uuid)
      RETURNING id, name`;
  const params = [companyId, creatorId, keyId ?? null];
  let revoked: RevokedKey[];
  if (tx) {
    const res = (await tx.execute(
      sql`UPDATE api_keys SET is_active = false, revoked_at = COALESCE(revoked_at, now())
           WHERE company_id = ${companyId}::uuid AND created_by = ${creatorId}::uuid
             AND revoked_at IS NULL
             AND (${keyId ?? null}::uuid IS NULL OR id = ${keyId ?? null}::uuid)
           RETURNING id, name`
    )) as unknown as { rows?: RevokedKey[] } | RevokedKey[];
    revoked = Array.isArray(res) ? res : (res.rows ?? []);
  } else {
    revoked = (await pq<RevokedKey>(text, params)).rows;
  }
  for (const key of revoked) {
    await recordAudit({
      userId: input.actorId ?? null,
      companyId,
      action: "api_key.revoke",
      entityType: "api_key",
      entityId: key.id,
      extra: { reason: input.reason, creatorId },
      req: input.req,
      tx,
    });
  }
  return revoked;
}
