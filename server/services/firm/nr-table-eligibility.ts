import { sql, type SQL } from "drizzle-orm";
import { PgDialect } from "drizzle-orm/pg-core";
import { NR_FIRM_ID } from "./scope";
import { linkInForceSql } from "./link-window";

/**
 * SQL predicate (T-664): the hard-coded NR client VAT-group name table may apply to the company in
 * `companyIdRef` (for example `companies.id`). It is NR's own table, so it applies only when the
 * company has an NR link in force (status, starts_at and ends_at as `linkInForceSql`), or has no
 * firm_client_links row at all (a legacy NR client). A company another firm created, or whose
 * link was revoked, declined or expired, never inherits it. The caller still applies the
 * company_type gate (`resolveNrClientVatPeriodStartMonth`).
 */
export function nrTableEligibleSql(companyIdRef: string): SQL {
  const ref = sql.raw(companyIdRef);
  const nrId = sql.raw(`'${NR_FIRM_ID}'`);
  return sql`(not exists (select 1 from firm_client_links fcl where fcl.company_id = ${ref})
    or exists (select 1 from firm_client_links fcl where fcl.company_id = ${ref}
      and fcl.firm_id = ${nrId} and ${linkInForceSql("fcl")}))`;
}

/** The same predicate as plain SQL text, for the raw `pool.query` readers (no bind parameters). */
export function nrTableEligibleSqlText(companyIdRef: string): string {
  const { sql: text, params } = new PgDialect().sqlToQuery(nrTableEligibleSql(companyIdRef));
  if (params.length !== 0)
    throw new Error("nrTableEligibleSqlText: fragment must have no bind params");
  return text;
}
