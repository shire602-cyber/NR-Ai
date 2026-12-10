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

it("[T1042] account ledger opening balance cuts at the UAE midnight (local < from)", async () => {
  const t = await h.createTenant();
  await seedEntry(t, "2025-03-01 19:59:59.999", 1, 1); // local 2025-03-01: before from
  await seedEntry(t, "2025-03-01 20:00:00.000", 10, 2); // local 2025-03-02: in the period
  await seedEntry(t, "2025-03-01 20:00:00.001", 100, 3);
  const bank = await accountByCode(t, "1020");
  const { accountLedger } = await import("../../server/reporting/account-ledger");
  const r = await accountLedger(t.company.id, bank.id, { from: "2025-03-02", to: "2025-03-02" });
  expect(r.openingBalance).toBe(0.01);
  expect(r.totalDebit).toBe(1.1);
  expect(r.closingBalance).toBe(1.11);
  expect(r.totalCount).toBe(2);
});

it("[T1042] bank reconciliation statement includes GL lines up to the UAE end-of-day of periodEnd", async () => {
  const t = await h.createTenant();
  const ba = await t.as.post(`/api/companies/${t.company.id}/bank-accounts`, {
    nameEn: "Main",
    bankName: "ENBD",
    currency: "AED",
  });
  expect(ba.status, ba.text).toBe(201);
  const equity = await accountByCode(t, "3010");
  const ids: string[] = [];
  for (const [n, ts] of [
    [1, "2026-10-31 19:59:59.999"], // local Oct 31: in
    [2, "2026-10-31 20:00:00.000"], // local Nov 1: out
    [3, "2026-10-31 20:00:00.001"], // local Nov 1: out
  ] as const) {
    const [e] = await h.sql<{ id: string }>(
      `INSERT INTO journal_entries (company_id, entry_number, date, created_by, status)
       VALUES ($1, $2, $3::timestamp, $4, 'posted') RETURNING id`,
      [t.company.id, `T1042-BR-${n}`, ts, t.user.id]
    );
    await h.sql(
      `INSERT INTO journal_lines (entry_id, account_id, debit, credit)
       VALUES ($1, $2, 100, 0), ($1, $3, 0, 100)`,
      [e.id, ba.body.glAccountId, equity.id]
    );
    ids.push(e.id);
  }
  const st = await t.as.get(
    `/api/companies/${t.company.id}/bank-accounts/${ba.body.id}/reconciliation-statement?periodEnd=2026-10-31&statementClosingBalance=0.00`
  );
  expect(st.status, st.text).toBe(200);
  expect(st.body.depositsInTransit.map((i: { id: string }) => i.id)).toEqual([ids[0]]);
});
