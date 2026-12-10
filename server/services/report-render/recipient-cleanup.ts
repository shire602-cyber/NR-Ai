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

function rowsOf(result: unknown): Array<{ company_id: string }> {
  return (Array.isArray(result) ? result : ((result as { rows?: unknown[] }).rows ?? [])) as Array<{
    company_id: string;
  }>;
}

async function actorOf(exec: Pick<Executor, "select">, userId: string) {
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
  return actor?.email && actor.userType !== "client_portal" ? actor : null;
}

/** Companies whose recipient lists name this person's address and where they can read reports now. */
export async function companiesListingWithAccess(
  exec: Executor,
  userId: string
): Promise<string[]> {
  // Loaded here: the access policy imports the firm scope code that calls this module.
  const { scopedCompanyPermissionFailure } = await import("../../middleware/companyRolePolicy");
  const actor = await actorOf(exec, userId);
  if (!actor?.email) return [];
  const email = actor.email.trim().toLowerCase();
  const listed = rowsOf(
    await exec.execute(sql`
      SELECT DISTINCT s.company_id AS company_id
        FROM company_report_delivery_subscriptions s
       WHERE s.recipients_override IS NOT NULL
         AND EXISTS (SELECT 1 FROM regexp_split_to_table(s.recipients_override, '[\\s,;]+') t
                      WHERE ${TOKEN} = ${email})`)
  );
  const out: string[] = [];
  for (const { company_id: companyId } of listed) {
    if ((await scopedCompanyPermissionFailure(actor, companyId, "reports.read", exec)) === null) {
      out.push(companyId);
    }
  }
  return out;
}

/**
 * Takes one address out of the recipient lists of exactly these companies (or swaps it for
 * `replacement`). Without a replacement, report mail still waiting for that address in those
 * companies is cancelled too. There is deliberately no "all companies" form.
 */
export async function removeAddressFromSubscriptions(
  exec: Pick<Executor, "execute">,
  address: string,
  companyIds: string[],
  replacement?: string
): Promise<void> {
  const email = address.trim().toLowerCase();
  if (!email || companyIds.length === 0) return;
  const ids = sql.join(
    companyIds.map((id) => sql`${id}::uuid`),
    sql`, `
  );
  const next = replacement?.trim().toLowerCase();
  const mapped = next ? sql`CASE WHEN ${TOKEN} = ${email} THEN ${next} ELSE t END` : sql`t`;
  const filter = next ? sql`` : sql`AND ${TOKEN} <> ${email}`;
  await exec.execute(sql`
    UPDATE company_report_delivery_subscriptions s
       SET recipients_override = coalesce(
             nullif((SELECT string_agg(x, ', ' ORDER BY first_pos) FROM (
                       SELECT ${mapped} AS x, min(ord) AS first_pos
                         FROM regexp_split_to_table(s.recipients_override, '[\\s,;]+')
                              WITH ORDINALITY AS u(t, ord)
                        WHERE t <> '' ${filter}
                        GROUP BY 1) q), ''),
             ${NO_RECIPIENTS_TEXT}),
           updated_at = (statement_timestamp() AT TIME ZONE 'UTC')
     WHERE s.recipients_override IS NOT NULL AND s.company_id IN (${ids})
       AND EXISTS (SELECT 1 FROM regexp_split_to_table(s.recipients_override, '[\\s,;]+') t
                    WHERE ${TOKEN} = ${email})`);
  if (!next) {
    await exec.execute(sql`
      UPDATE email_outbox
         SET status = 'cancelled', locked_until = NULL, html = NULL, text_body = NULL,
             last_error = NULL, updated_at = (statement_timestamp() AT TIME ZONE 'UTC')
       WHERE category = 'report_delivery' AND company_id IN (${ids})
         AND lower(trim(to_address)) = ${email}
         AND status IN ('queued', 'retrying', 'blocked_no_provider')`);
  }
}

/**
 * For each person: in these companies only, take their address out of the lists where they no
 * longer have access. Someone who still has access another way is left alone. Run it inside the
 * transaction that ended the access.
 */
export async function tidyRecipientsOfUsers(
  exec: Executor,
  userIds: string[],
  companyIds: string[]
): Promise<void> {
  if (companyIds.length === 0) return;
  const { scopedCompanyPermissionFailure } = await import("../../middleware/companyRolePolicy");
  for (const userId of userIds) {
    const actor = await actorOf(exec, userId);
    if (!actor?.email) continue;
    const gone: string[] = [];
    for (const companyId of companyIds) {
      if ((await scopedCompanyPermissionFailure(actor, companyId, "reports.read", exec)) !== null) {
        gone.push(companyId);
      }
    }
    await removeAddressFromSubscriptions(exec, actor.email, gone);
  }
}
