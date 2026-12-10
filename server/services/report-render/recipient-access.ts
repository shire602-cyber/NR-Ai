/**
 * Send-time check of report delivery recipients: a registered user's address is kept only while
 * that person can read the company's reports (the API's own check), with a few exceptions
 * noted below.
 */
import { pool } from "../../db";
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
  const holders = await pool.query(
    `SELECT id, is_admin, user_type, firm_role FROM users WHERE lower(email) = $1`,
    [email]
  );
  for (const row of holders.rows as Array<{
    id: string;
    is_admin: boolean;
    user_type: string | null;
    firm_role: string | null;
  }>) {
    const actor = {
      id: row.id,
      isAdmin: row.is_admin,
      userType: row.user_type,
      firmRole: row.firm_role,
    } as Parameters<typeof scopedCompanyPermissionFailure>[0];
    // A customer contact with live portal access may have been typed in on purpose.
    if (row.user_type === "client_portal") {
      const live = await pool.query(
        `SELECT 1 FROM customer_portal_accounts
          WHERE user_id = $1 AND company_id = $2 AND revoked_at IS NULL LIMIT 1`,
        [row.id, companyId]
      );
      if (live.rows.length) return true;
    }
    if ((await scopedCompanyPermissionFailure(actor, companyId, "reports.read")) === null) {
      return true;
    }
    const { rows } = await pool.query(TIED_TO_COMPANY_SQL, [companyId, row.id, email]);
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
