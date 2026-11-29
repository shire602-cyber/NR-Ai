/**
 * Link window predicates shared by listings and background readers (B1). Kept free of service
 * imports so low-level modules (outbox, notifications, scheduled jobs) can use them.
 */
import { sql, type SQL } from "drizzle-orm";

/** The link row `alias` grants access now: active, started and not past its end date. */
export function linkInForceSql(alias: string): SQL {
  const a = sql.raw(alias);
  const now = sql`(statement_timestamp() at time zone 'UTC')`;
  return sql`(${a}.status = 'active' and (${a}.starts_at is null or ${a}.starts_at <= ${now}) and (${a}.ends_at is null or ${a}.ends_at > ${now}))`;
}

/**
 * Predicate on company_users: this membership was created by an external practice and its link is
 * no longer in force (expired, not started, revoked). Such a row grants nothing; a direct
 * membership (owner, accountant) is never matched and keeps working.
 */
export function firmGrantOutOfForce(): SQL {
  return sql`exists (select 1 from firm_company_grants g join firms gf on gf.id = g.firm_id
    where g.membership_id = "company_users"."id" and g.created_membership and not gf.is_nr
      and not exists (select 1 from firm_client_links gl where gl.firm_id = g.firm_id
        and gl.company_id = g.company_id and ${linkInForceSql("gl")}))`;
}

/**
 * Scalar on company_users: the access level of the link behind a practice-created membership
 * (null for a direct membership). Role lookups cap the stored role at it, so a role written by
 * any path can never exceed what the client owner allowed.
 */
export function firmGrantCeiling(): SQL<string | null> {
  return sql<string | null>`(select gl.access_level from firm_company_grants g
    join firms gf on gf.id = g.firm_id
    join firm_client_links gl on gl.firm_id = g.firm_id and gl.company_id = g.company_id and gl.status = 'active'
    where g.membership_id = "company_users"."id" and g.created_membership and not gf.is_nr limit 1)`;
}

/** Off by default (X6b): external accounting firms stay out of /api/firm/* until the owner enables them. */
export function externalPracticesEnabled(): boolean {
  return process.env.FIRM_EXTERNAL_PRACTICES === "true";
}

/** Raw SQL scalar: the access level capping the practice-created company_users row `alias` (null if direct). */
export function membershipCeilingRaw(alias: string): string {
  return `(SELECT fl.access_level FROM firm_company_grants fg
    JOIN firms ff ON ff.id = fg.firm_id
    JOIN firm_client_links fl ON fl.firm_id = fg.firm_id AND fl.company_id = fg.company_id AND fl.status = 'active'
    WHERE fg.membership_id = ${alias}.id AND fg.created_membership AND NOT ff.is_nr LIMIT 1)`;
}

/**
 * Raw SQL text: the company_users row `alias` is NOT a practice-created membership whose link has
 * left its window (expired, not started or revoked). Direct memberships always match.
 */
export function membershipInForceRaw(alias: string): string {
  return `NOT EXISTS (SELECT 1 FROM firm_company_grants fg JOIN firms ff ON ff.id = fg.firm_id
    WHERE fg.membership_id = ${alias}.id AND fg.created_membership AND NOT ff.is_nr
      AND NOT EXISTS (SELECT 1 FROM firm_client_links fl WHERE fl.firm_id = fg.firm_id
        AND fl.company_id = fg.company_id AND fl.status = 'active'
        AND (fl.starts_at IS NULL OR fl.starts_at <= (statement_timestamp() AT TIME ZONE 'UTC'))
        AND (fl.ends_at IS NULL OR fl.ends_at > (statement_timestamp() AT TIME ZONE 'UTC'))))`;
}
