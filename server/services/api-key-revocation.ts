/**
 * API key revocation when the creator loses the right to hold keys (T-252).
 *
 * A company API key acts as its creator. It may only work while the creator still holds the
 * permission the create route requires (`settings.company`). This module holds that predicate,
 * the revoke statement (same columns as DELETE /api/api-keys/:id) and the audit row the route
 * writes. Everything here uses the pool: never call it inside a transaction.
 */
import type { Request } from "express";
import { userHoldsCompanyPermission } from "../middleware/companyRolePolicy";
import { pq } from "./connectors/pq";
import { recordAudit } from "./audit.service";

/** The permission POST /api/companies/:companyId/api-keys requires. */
export const API_KEY_HOLDER_PERMISSION = "settings.company" as const;

/**
 * Does the key's creator still hold the permission the create route requires? Same gate as that
 * route (`userHoldsCompanyPermission`): company role, NR firm assignment, firm grant ceiling.
 */
export async function creatorMayHoldApiKey(
  companyId: string,
  creatorId: string | null | undefined
): Promise<boolean> {
  if (!creatorId) return false;
  return userHoldsCompanyPermission(creatorId, companyId, API_KEY_HOLDER_PERMISSION);
}

interface RevokedKey {
  id: string;
  name: string;
}

/**
 * Revoke live keys created by `creatorId` in `companyId` (or only `keyId`; a null creator needs a
 * keyId). The row is kept; it can never authenticate again. Writes the same `api_key.revoke`
 * audit entry as the revoke route, once per key actually revoked.
 */
export async function revokeApiKeysOfCreator(input: {
  companyId: string;
  creatorId: string | null;
  keyId?: string;
  actorId?: string | null;
  reason: string;
  req?: Request;
}): Promise<RevokedKey[]> {
  const { companyId, creatorId, keyId } = input;
  if (!creatorId && !keyId) return [];
  const { rows: revoked } = await pq<RevokedKey>(
    `UPDATE api_keys SET is_active = false, revoked_at = COALESCE(revoked_at, now())
      WHERE company_id = $1 AND created_by IS NOT DISTINCT FROM $2::uuid AND revoked_at IS NULL
        AND ($3::uuid IS NULL OR id = $3::uuid)
      RETURNING id, name`,
    [companyId, creatorId, keyId ?? null]
  );
  for (const key of revoked) {
    await recordAudit({
      userId: input.actorId ?? null,
      companyId,
      action: "api_key.revoke",
      entityType: "api_key",
      entityId: key.id,
      extra: { reason: input.reason, creatorId },
      req: input.req,
    });
  }
  return revoked;
}
