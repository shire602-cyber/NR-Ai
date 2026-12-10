/**
 * Send-time check of report delivery recipients.
 *
 * An address typed into a subscription is free text, so a person who later loses access to the
 * company (removed, role changed, practice link ended, staff unassigned) would otherwise keep
 * receiving the pack. Before a send, a registered user's address is kept only while that person
 * can still read the company's reports (the same check the API uses). An address that matches
 * nobody, or someone with no trace of ever being tied to this company, is an outside recipient
 * chosen on purpose (for example the company's own accountant) and is left alone.
 */
import { eq } from "drizzle-orm";
import { db, pool } from "../../db";
import { users } from "../../../shared/schema";
import { scopedCompanyPermissionFailure } from "../../middleware/companyRolePolicy";

/** Any sign that this person was tied to the company before (membership, grant, invite, activity). */
const TIED_TO_COMPANY_SQL = `
  SELECT (
    EXISTS (SELECT 1 FROM company_users WHERE company_id = $1 AND user_id = $2)
    OR EXISTS (SELECT 1 FROM firm_company_grants WHERE company_id = $1 AND user_id = $2)
    OR EXISTS (SELECT 1 FROM firm_staff_assignments WHERE company_id = $1 AND user_id = $2)
    OR EXISTS (SELECT 1 FROM firm_staff_access_requests WHERE company_id = $1 AND user_id = $2)
    OR EXISTS (SELECT 1 FROM firm_members fm JOIN firm_client_links fl ON fl.firm_id = fm.firm_id
                WHERE fl.company_id = $1 AND fm.user_id = $2)
    OR EXISTS (SELECT 1 FROM company_invitations
                WHERE company_id = $1 AND status IN ('accepted', 'revoked')
                  AND (accepted_user_id = $2 OR lower(email) = $3))
    OR EXISTS (SELECT 1 FROM audit_logs WHERE company_id = $1 AND user_id = $2)
    OR EXISTS (SELECT 1 FROM audit_logs
                WHERE company_id = $1 AND action IN ('team.remove', 'team.role_change')
                  AND position($2::text in coalesce(details, '')) > 0)
    OR EXISTS (SELECT 1 FROM company_report_delivery_subscriptions
                WHERE company_id = $1 AND (created_by = $2 OR updated_by = $2))
  ) AS tied`;

/**
 * True when a report email may still go to this address. Throws when the check cannot be made
 * (callers hold the send and retry; they never send on an error).
 */
export async function recipientMayReceiveReports(
  companyId: string,
  address: string
): Promise<boolean> {
  const email = address.trim().toLowerCase();
  const holders = await pool.query(`SELECT id FROM users WHERE lower(email) = $1`, [email]);
  for (const { id } of holders.rows as Array<{ id: string }>) {
    const [actor] = await db
      .select({
        id: users.id,
        isAdmin: users.isAdmin,
        userType: users.userType,
        firmRole: users.firmRole,
      })
      .from(users)
      .where(eq(users.id, id));
    if (!actor) continue;
    if ((await scopedCompanyPermissionFailure(actor, companyId, "reports.read")) === null) {
      return true;
    }
    const { rows } = await pool.query(TIED_TO_COMPANY_SQL, [companyId, id, email]);
    if (rows[0]?.tied) return false;
  }
  return true;
}

export async function filterRecipientsWithAccess(
  companyId: string,
  addresses: string[]
): Promise<string[]> {
  const kept: string[] = [];
  for (const address of addresses) {
    if (await recipientMayReceiveReports(companyId, address)) kept.push(address);
  }
  return kept;
}
