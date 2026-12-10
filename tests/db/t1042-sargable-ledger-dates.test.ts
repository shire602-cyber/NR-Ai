/**
 * T-1042: ledger date filters are sargable range predicates on the raw `journal_entries.date`
 * (timestamp, UTC wall clock) instead of wrapping the column in a UTC+4 local-date conversion.
 * Figures must not move: the UAE midnight boundary (20:00:00.000 UTC) is pinned on both bounds,
 * and the old and new predicates are compared over a spread of timestamps.
 */
import { expect, it } from "vitest";
import { accountByCode, useHarness } from "./harness";
import {
  localDateBeforeSql,
  localDateOnOrAfterSql,
  localDateOnOrBeforeSql,
} from "../../server/reporting/settlement";

const h = useHarness();

async function seedEntry(
  t: Awaited<ReturnType<typeof h.createTenant>>,
  ts: string,
  fils: number,
  n: number
) {
  const bank = await accountByCode(t, "1020");
  const sales = await accountByCode(t, "4010");
  await h.sql(
    `WITH e AS (
       INSERT INTO journal_entries (company_id, entry_number, date, created_by, status)
       VALUES ($1, $2, $3::timestamp, $4, 'posted') RETURNING id)
     INSERT INTO journal_lines (entry_id, account_id, debit, credit)
     SELECT e.id, leg.a, leg.d, leg.c FROM e CROSS JOIN (VALUES ($5::uuid, $6::numeric, 0), ($7::uuid, 0, $6::numeric)) leg(a,d,c)`,
    [t.company.id, `T1042-${n}`, ts, t.user.id, bank.id, fils / 100, sales.id]
  );
}

async function bankDebit(companyId: string, from: string | null, to: string | null) {
  const { accountTotals } = await import("../../server/reporting/ledger-query");
  const { pool } = await import("../../server/db");
  const t = await accountTotals(companyId, { from, to }, pool);
  let sum = 0;
  for (const v of t.values()) sum += v.debit;
  return sum;
}

it("[T1042] UAE midnight boundary: 19:59:59.999Z, 20:00:00.000Z, 20:00:00.001Z on from and to", async () => {
  const t = await h.createTenant();
  // Amounts 1, 10, 100 fils so each total identifies which entries it holds.
  await seedEntry(t, "2025-03-01 19:59:59.999", 1, 1); // local 2025-03-01
  await seedEntry(t, "2025-03-01 20:00:00.000", 10, 2); // local 2025-03-02
  await seedEntry(t, "2025-03-01 20:00:00.001", 100, 3); // local 2025-03-02
  const id = t.company.id;
  expect(await bankDebit(id, null, "2025-03-01")).toBe(1);
  expect(await bankDebit(id, null, "2025-03-02")).toBe(111);
  expect(await bankDebit(id, "2025-03-02", null)).toBe(110);
  expect(await bankDebit(id, "2025-03-01", null)).toBe(111);
  expect(await bankDebit(id, "2025-03-02", "2025-03-02")).toBe(110);
  expect(await bankDebit(id, "2025-03-01", "2025-03-01")).toBe(1);
  expect(await bankDebit(id, null, null)).toBe(111);
});

it("[T1042] month and year ends", async () => {
  const t = await h.createTenant();
  await seedEntry(t, "2025-03-31 19:59:59.999", 1, 1); // local Mar 31
  await seedEntry(t, "2025-03-31 20:00:00.000", 10, 2); // local Apr 1
  await seedEntry(t, "2025-12-31 19:59:59.999", 100, 3); // local Dec 31
  await seedEntry(t, "2025-12-31 20:00:00.000", 1000, 4); // local Jan 1 2026
  const id = t.company.id;
  expect(await bankDebit(id, "2025-03-01", "2025-03-31")).toBe(1);
  expect(await bankDebit(id, "2025-04-01", "2025-04-30")).toBe(10);
  expect(await bankDebit(id, "2025-01-01", "2025-12-31")).toBe(111);
  expect(await bankDebit(id, "2026-01-01", "2026-12-31")).toBe(1000);
});

it("[T1042] old predicate equals new predicate over a spread of timestamps, incl. sub-second", async () => {
  const dates = [
    "2024-02-29",
    "2025-01-01",
    "2025-03-01",
    "2025-03-31",
    "2025-12-31",
    "2026-01-01",
  ];
  const OLD = "((je.date + interval '4 hours')::date)";
  const rows = await h.sql<{ bad: string; n: string }>(
    `WITH ts AS (
       SELECT x AS date FROM generate_series('2024-01-01'::timestamp, '2026-03-01'::timestamp,
              interval '37 minutes 13.123 seconds') x
       UNION ALL
       SELECT d + (h || ' hours')::interval + (ms || ' milliseconds')::interval
         FROM unnest($1::date[]) d, generate_series(-5, 24) h, unnest(ARRAY[-1, 0, 1, 500, 999]) ms
     ), bounds AS (SELECT d FROM unnest($1::date[] || ARRAY[NULL]::date[]) d)
     SELECT COUNT(*) FILTER (WHERE
              ((${OLD} >= b.d) IS DISTINCT FROM (${localDateOnOrAfterSql("je.date", "b.d")}))
           OR ((${OLD} <= b.d) IS DISTINCT FROM (${localDateOnOrBeforeSql("je.date", "b.d")}))
           OR ((${OLD} <  b.d) IS DISTINCT FROM (${localDateBeforeSql("je.date", "b.d")}))) AS bad,
            COUNT(*) AS n
       FROM (SELECT date FROM ts) je CROSS JOIN bounds b`,
    [dates]
  );
  expect(Number(rows[0].n)).toBeGreaterThan(200000);
  expect(Number(rows[0].bad)).toBe(0);
});

it("[T1042] EXPLAIN before/after on ~20k lines (reported, results must match)", async () => {
  const t = await h.createTenant();
  const other = await h.createTenant();
  const bank = await accountByCode(t, "1020");
  const sales = await accountByCode(t, "4010");
  for (const [co, user, b, s] of [
    [t.company.id, t.user.id, bank.id, sales.id],
    [
      other.company.id,
      other.user.id,
      (await accountByCode(other, "1020")).id,
      (await accountByCode(other, "4010")).id,
    ],
  ] as const) {
    await h.sql(
      `WITH entries AS (
         INSERT INTO journal_entries (company_id, entry_number, date, created_by, status)
         SELECT $1, 'X-' || n, '2024-01-01'::timestamp + (n * interval '105 minutes'), $2, 'posted'
           FROM generate_series(1, 10000) n RETURNING id)
       INSERT INTO journal_lines (entry_id, account_id, debit, credit)
       SELECT e.id, leg.a, leg.d, leg.c FROM entries e
         CROSS JOIN (VALUES ($3::uuid,1,0), ($4::uuid,0,1)) leg(a,d,c)`,
      [co, user, b, s]
    );
  }
  await h.sql("ANALYZE journal_entries");
  await h.sql("ANALYZE journal_lines");
  const OLD = "((je.date + interval '4 hours')::date)";
  const base = `SELECT COALESCE(SUM(ROUND(jl.debit * 100)),0) AS d FROM journal_lines jl
      JOIN journal_entries je ON je.id = jl.entry_id
     WHERE je.company_id = $1 AND je.status = 'posted'`;
  const oldQ = `${base} AND ${OLD} >= $2::date AND ${OLD} <= $3::date`;
  const newQ = `${base} AND ${localDateOnOrAfterSql("je.date", "$2::date")}
      AND ${localDateOnOrBeforeSql("je.date", "$3::date")}`;
  const p = [t.company.id, "2024-06-01", "2024-06-30"];
  expect(await h.sql(newQ, p)).toEqual(await h.sql(oldQ, p));
  for (const [label, q] of [
    ["OLD", oldQ],
    ["NEW", newQ],
  ] as const) {
    const plan = await h.sql<{ "QUERY PLAN": string }>(`EXPLAIN (ANALYZE, BUFFERS) ${q}`, p);
    console.log(`T1042 EXPLAIN ${label}\n${plan.map((r) => r["QUERY PLAN"]).join("\n")}`);
  }
});
