/**
 * In-route reachability guard, kept in its own module so both auth.ts (requireCompanyAccess) and
 * companyRolePolicy.ts can import it without an import cycle (auth.ts <-> companyRolePolicy.ts
 * deadlocks the bundled ESM top-level-await init). It must not import either of them.
 */
import { storage } from "../storage";
import { DomainError } from "../errors";

type ReachableActor = Pick<Express.User, "id" | "isAdmin" | "userType" | "firmRole">;

/**
 * In-route membership check for handlers that guard themselves (expense claims, invoices, sales
 * receipts, requireCompanyAccess). One rule for every actor, bypass roles included: a company the
 * caller cannot reach is a 404 "Company not found", byte-identical to a missing one, never a 403.
 * Unlike the central policy's denyNonMember, a firm link does not earn a 403 here: these guards
 * have no permission to report, so the tenancy rule applies.
 */
export async function assertCompanyReachable(
  user: ReachableActor,
  companyId: string
): Promise<void> {
  if (await storage.hasCompanyAccess(user.id, companyId, user.firmRole)) return;
  throw new DomainError("NOT_FOUND", 404, undefined, "Company not found");
}
