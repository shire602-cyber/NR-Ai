/**
 * Company scope guards for routes that requirePermission alone leaves open.
 *
 * requirePermission and the global company policy let platform admins and every NR firm role through
 * with no company check (companyRolePolicy.bypassesCompanyRoles). A route that reads or writes one
 * company's data therefore needs one of these in front of requirePermission: a company the caller
 * cannot reach through storage.hasCompanyAccess (membership, or an NR firm_owner / assigned
 * firm_admin) answers the same 404 as a company that does not exist, and a malformed id gives the
 * same 404 (T-113, T-130). Members still get the role check from requirePermission afterwards.
 */
import type { NextFunction, Request, RequestHandler, Response } from "express";
import { storage } from "../storage";
import { DomainError } from "../errors";
import { zUuid } from "../../shared/validators/primitives";

async function assertCompanyScope(req: Request, companyId: unknown): Promise<void> {
  const userId = req.user?.id;
  if (!userId) throw new DomainError("UNAUTHORIZED", 401);
  const parsed = zUuid.safeParse(companyId);
  // req.user.firmRole saves hasCompanyAccess a users lookup when the auth layer loaded it.
  const ok =
    parsed.success && (await storage.hasCompanyAccess(userId, parsed.data, req.user?.firmRole));
  if (!ok) throw new DomainError("NOT_FOUND", 404, undefined, "Company not found");
}

function guard(read: (req: Request) => unknown): RequestHandler {
  return (req: Request, _res: Response, next: NextFunction) => {
    assertCompanyScope(req, read(req))
      .then(() => next())
      .catch(next);
  };
}

/** Company id from the `:companyId` path parameter. */
export const requireCompanyScope: RequestHandler = guard((req) => req.params.companyId);

/** Company id from the `companyId` query parameter (routes that are not company-prefixed). */
export const requireCompanyScopeFromQuery: RequestHandler = guard(
  (req) => (req.query as Record<string, unknown> | undefined)?.companyId
);

/**
 * Company id from `req.body.companyId`. Runs before strictBody, so it reads the raw body; a missing
 * or malformed id gets the same 404 (strictBody still validates the body afterwards).
 */
export const requireCompanyScopeFromBody: RequestHandler = guard(
  (req) => (req.body as Record<string, unknown> | undefined)?.companyId
);
