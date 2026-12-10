/**
 * Keeps typed report recipients in step with who still has access.
 *
 * When a person's access to a company ends, their address is taken out of that company's
 * subscription recipient lists in the same transaction. A list that ends up empty is stored as
 * NO_RECIPIENTS_TEXT, which the delivery code reads as "send to nobody" (never as "use the
 * default audience"), so the run is blocked for lack of recipients.
 */
import { and, eq, sql } from "drizzle-orm";
import type { db as appDb } from "../../db";
import { users } from "../../../shared/schema";

type Executor = Pick<typeof appDb, "select" | "execute">;

export const NO_RECIPIENTS_TEXT = "No recipients";

export function isNoRecipientsText(value: string | null | undefined): boolean {
  return (value ?? "").trim().toLowerCase() === NO_RECIPIENTS_TEXT.toLowerCase();
}

const TOKEN = sql`lower(trim(both '<>' from t))`;

/** Takes one address out of the recipient lists of the given companies (all when omitted). */
export async function removeAddressFromSubscriptions(
  exec: Pick<Executor, "execute">,
  address: string,
  companyIds?: string[]
): Promise<void> {
  const email = address.trim().toLowerCase();
  if (!email || (companyIds && companyIds.length === 0)) return;
  const scope = companyIds
    ? sql`AND s.company_id IN (${sql.join(
        companyIds.map((id) => sql`${id}::uuid`),
        sql`, `
      )})`
    : sql``;
  await exec.execute(sql`
    UPDATE company_report_delivery_subscriptions s
       SET recipients_override = coalesce(
             nullif(array_to_string(ARRAY(
               SELECT t FROM regexp_split_to_table(s.recipients_override, '[\\s,;]+') t
                WHERE t <> '' AND ${TOKEN} <> ${email}), ', '), ''),
             ${NO_RECIPIENTS_TEXT}),
           updated_at = (statement_timestamp() AT TIME ZONE 'UTC')
     WHERE s.recipients_override IS NOT NULL ${scope}
       AND EXISTS (SELECT 1 FROM regexp_split_to_table(s.recipients_override, '[\\s,;]+') t
                    WHERE ${TOKEN} = ${email})`);
}

/**
 * For each person: where their address is typed into a company's subscriptions and they no
 * longer have access to that company, take it out. Someone who still has access another way
 * (another role, firm access, staff role) is left alone. Run it inside the transaction that
 * ended the access.
 */
export async function tidyRecipientsOfUsers(
  exec: Executor,
  userIds: string[],
  companyIds?: string[]
): Promise<void> {
  // Loaded here: the access policy imports the firm scope code that calls this module.
  const { scopedCompanyPermissionFailure } = await import("../../middleware/companyRolePolicy");
  for (const userId of userIds) {
    const [actor] = await exec
      .select({
        id: users.id,
        email: users.email,
        isAdmin: users.isAdmin,
        userType: users.userType,
        firmRole: users.firmRole,
      })
      .from(users)
      .where(and(eq(users.id, userId)));
    if (!actor?.email || actor.userType === "client_portal") continue;
    const email = actor.email.trim().toLowerCase();
    const result: unknown = await exec.execute(sql`
      SELECT DISTINCT s.company_id AS company_id
        FROM company_report_delivery_subscriptions s
       WHERE s.recipients_override IS NOT NULL
         AND EXISTS (SELECT 1 FROM regexp_split_to_table(s.recipients_override, '[\\s,;]+') t
                      WHERE ${TOKEN} = ${email})`);
    const rows = (
      Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])
    ) as Array<{ company_id: string }>;
    for (const { company_id: companyId } of rows) {
      if (companyIds && !companyIds.includes(companyId)) continue;
      if ((await scopedCompanyPermissionFailure(actor, companyId, "reports.read", exec)) === null) {
        continue;
      }
      await removeAddressFromSubscriptions(exec, email, [companyId]);
    }
  }
}
