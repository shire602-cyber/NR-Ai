/**
 * T-461: the account ledger filters on UAE calendar dates (like the trial balance) and computes
 * its opening balance, totals and running balance in SQL, with real paging.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();

interface Row {
  id: string;
  journalEntryId: string;
  debit: number;
  credit: number;
  runningBalance: number;
  isClosingEntry: boolean;
}

const ledgerUrl = (accountId: string, qs = "") => `/api/accounts/${accountId}/ledger${qs}`;

async function setEntryDate(entryId: string, stamp: string) {
  await h.sql(`UPDATE journal_entries SET date = $2::timestamp WHERE id = $1`, [entryId, stamp]);
}

async function seed(t: Tenant) {
  const bank = await accountByCode(t, "1020");
  const e1 = await postJournalEntry(t, {
    date: "2026-03-15",
    lines: [
      { code: "1020", debit: 100 },
      { code: "4020", credit: 100 },
    ],
  });
  const noon = await postJournalEntry(t, {
    date: "2026-03-31",
    lines: [
      { code: "1020", debit: 50 },
      { code: "4020", credit: 50 },
    ],
  });
  const evening = await postJournalEntry(t, {
    date: "2026-03-31",
    lines: [
      { code: "1020", debit: 70 },
      { code: "4020", credit: 70 },
    ],
  });
  // 12:00Z is 16:00 in the UAE (31 March); 20:00Z is 00:00 on 1 April in the UAE.
  await setEntryDate(noon.id, "2026-03-31 12:00:00");
  await setEntryDate(evening.id, "2026-03-31 20:00:00");

  // 45 lines on the bank account in April: 44 x 1.00 debit and one 4.00 credit.
  const lines = [
    ...Array.from({ length: 44 }, () => ({ code: "1020", debit: 1 })),
    { code: "1020", credit: 4 },
    { code: "4020", credit: 44 },
    { code: "4020", debit: 4 },
  ];
  await postJournalEntry(t, { date: "2026-04-10", lines });

  const closing = await postJournalEntry(t, {
    date: "2026-04-20",
    lines: [
      { code: "1020", debit: 5 },
      { code: "4020", credit: 5 },
    ],
  });
  await h.sql(`UPDATE journal_entries SET source = 'year_end_close' WHERE id = $1`, [closing.id]);
  return { bank, e1, noon, evening, closing };
}

describe("T-461: account ledger on UAE dates with SQL totals", () => {
  it("[T-461] bounds, opening balance, paging, closing entries and tenancy", async () => {
    const t = await h.createTenant();
    const other = await h.createSecondTenant();
    const { bank, e1, noon, evening, closing } = await seed(t);

    // dateEnd=2026-03-31 includes the 12:00Z entry and leaves out the 20:00Z one (1 April, UAE).
    const upToMarch = await t.as.get(ledgerUrl(bank.id, "?dateEnd=2026-03-31"));
    expect(upToMarch.status, upToMarch.text).toBe(200);
    const marchIds = (upToMarch.body.entries as Row[]).map((r) => r.journalEntryId);
    expect(marchIds).toContain(noon.id);
    expect(marchIds).toContain(e1.id);
    expect(marchIds).not.toContain(evening.id);
    expect(upToMarch.body.totalCount).toBe(2);
    expect(upToMarch.body.closingBalance).toBe(150);

    // dateStart=2026-04-01 starts with the 20:00Z entry; the opening balance is the GL balance of
    // 2026-03-31, the same number the trial balance shows as of that day.
    const fromApril = await t.as.get(ledgerUrl(bank.id, "?dateStart=2026-04-01&limit=20"));
    expect(fromApril.status, fromApril.text).toBe(200);
    expect((fromApril.body.entries as Row[])[0].journalEntryId).toBe(evening.id);
    expect(fromApril.body.openingBalance).toBe(150);
    const tb = await t.as.get(
      `/api/companies/${t.company.id}/reports/trial-balance?to=2026-03-31&format=json`
    );
    expect(tb.status, tb.text).toBe(200);
    const tbBank = (tb.body.rows as Array<{ accountId: string; balance: number }>).find(
      (r) => r.accountId === bank.id
    );
    expect(tbBank?.balance).toBe(fromApril.body.openingBalance);

    // A bad date is a 400, never an empty ledger.
    for (const bad of ["dateStart=2026-02-31", "dateEnd=not-a-date", "dateStart=2026-4-1"]) {
      const res = await t.as.get(ledgerUrl(bank.id, `?${bad}`));
      expect(res.status, `${bad}: ${res.text}`).toBe(400);
    }

    // Three pages of 20, 20 and 7 rows; page rows are the allEntries slice with the same running
    // balances, and the last page ends on the closing balance.
    const pages: Row[][] = [];
    for (const offset of [0, 20, 40]) {
      const res = await t.as.get(
        ledgerUrl(bank.id, `?dateStart=2026-04-01&limit=20&offset=${offset}`)
      );
      expect(res.status, res.text).toBe(200);
      expect(res.body.totalCount).toBe(47);
      expect(res.body.truncated).toBe(false);
      pages.push(res.body.entries as Row[]);
    }
    expect(pages.map((p) => p.length)).toEqual([20, 20, 7]);
    // T-473: a page request never reads the full set; only export=1 does.
    expect(fromApril.body.allEntries).toEqual([]);
    const exported = await t.as.get(ledgerUrl(bank.id, "?dateStart=2026-04-01&limit=1&export=1"));
    expect(exported.status, exported.text).toBe(200);
    const all = exported.body.allEntries as Row[];
    expect(all).toHaveLength(47);
    expect(pages.flat().map((r) => r.id)).toEqual(all.map((r) => r.id));
    expect(pages.flat().map((r) => r.runningBalance)).toEqual(all.map((r) => r.runningBalance));
    expect(pages[2][pages[2].length - 1].runningBalance).toBe(fromApril.body.closingBalance);
    expect(fromApril.body.closingBalance).toBe(265);
    expect(fromApril.body.totalDebit).toBe(70 + 44 + 5);
    expect(fromApril.body.totalCredit).toBe(4);
    // The first row of page 2 continues from the last row of page 1.
    expect(pages[1][0].runningBalance).toBe(
      pages[0][19].runningBalance + pages[1][0].debit - pages[1][0].credit
    );

    // The closing entry is listed (as before), flagged, and counted in the closing balance.
    const closingRow = all.find((r) => r.journalEntryId === closing.id);
    expect(closingRow?.isClosingEntry).toBe(true);

    // The same ledger on the statement basis (closing entries left out) ties to the trial balance.
    const { accountLedger } = await import("../../server/reporting/account-ledger");
    const stmt = await accountLedger(t.company.id, bank.id, {
      to: "2026-12-31",
      includeClosing: false,
    });
    const tbAll = await t.as.get(
      `/api/companies/${t.company.id}/reports/trial-balance?to=2026-12-31&format=json`
    );
    const tbAllBank = (tbAll.body.rows as Array<{ accountId: string; balance: number }>).find(
      (r) => r.accountId === bank.id
    );
    expect(stmt.closingBalance).toBe(260);
    expect(stmt.closingBalance).toBe(tbAllBank?.balance);

    // Paging parameters are bounded; junk is ignored rather than breaking the query.
    const junk = await t.as.get(ledgerUrl(bank.id, "?limit=abc&offset=-5"));
    expect(junk.status, junk.text).toBe(200);

    // Another tenant's account is a 404.
    const foreign = await other.as.get(ledgerUrl(bank.id));
    expect(foreign.status).toBe(404);
  });

  it("[T-461] search escapes % and _, totals and running balance follow the search, limit is clamped", async () => {
    const t = await h.createTenant();
    const bank = await accountByCode(t, "1020");
    const post = (date: string, description: string, debit: number) =>
      postJournalEntry(t, {
        date,
        description,
        lines: [
          { code: "1020", debit },
          { code: "4020", credit: debit },
        ],
      });
    const a = await post("2026-05-01", "Promo 50% off", 10);
    await post("2026-05-02", "Promo 50 off", 20);
    const c = await post("2026-05-03", "ref_x", 30);
    await post("2026-05-04", "refXx", 40);

    const all = await t.as.get(ledgerUrl(bank.id));
    expect(all.body.totalCount).toBe(4);

    // "50%" matches the literal percent sign only, not "50 off" and not every row.
    const pct = await t.as.get(ledgerUrl(bank.id, `?search=${encodeURIComponent("50%")}`));
    expect(pct.status, pct.text).toBe(200);
    expect((pct.body.entries as Row[]).map((r) => r.journalEntryId)).toEqual([a.id]);
    expect(pct.body.totalCount).toBe(1);
    expect(pct.body.totalDebit).toBe(10);
    expect(pct.body.totalCredit).toBe(0);
    expect(pct.body.closingBalance).toBe(10);
    expect((pct.body.entries as Row[])[0].runningBalance).toBe(10);

    // "_" is a literal underscore: it matches "ref_x" and not "refXx".
    const us = await t.as.get(ledgerUrl(bank.id, `?search=${encodeURIComponent("_")}`));
    expect((us.body.entries as Row[]).map((r) => r.journalEntryId)).toEqual([c.id]);
    expect(us.body.totalDebit).toBe(30);
    expect(us.body.closingBalance).toBe(30);

    // The running balance under a search accumulates over the matching rows only.
    const promo = await t.as.get(ledgerUrl(bank.id, "?search=Promo"));
    expect((promo.body.entries as Row[]).map((r) => r.runningBalance)).toEqual([10, 30]);
    expect(promo.body.closingBalance).toBe(30);

    // limit is clamped to 1..max: 0 is one row, a missing or junk limit is the default page.
    const zero = await t.as.get(ledgerUrl(bank.id, "?limit=0"));
    expect(zero.body.entries).toHaveLength(1);
    const huge = await t.as.get(ledgerUrl(bank.id, "?limit=999999999"));
    expect(huge.status, huge.text).toBe(200);
    expect(huge.body.entries).toHaveLength(4);
    const none = await t.as.get(ledgerUrl(bank.id, "?limit=abc"));
    expect(none.body.entries).toHaveLength(4);
  });

  it("[T-461] allEntries is cut at the cap, flagged truncated, and totals still cover every row", async () => {
    const t = await h.createTenant();
    const bank = await accountByCode(t, "1020");
    for (const [i, day] of ["01", "02", "03"].entries()) {
      await postJournalEntry(t, {
        date: `2026-06-${day}`,
        lines: [
          { code: "1020", debit: 10 * (i + 1) },
          { code: "4020", credit: 10 * (i + 1) },
        ],
      });
    }
    const { accountLedger } = await import("../../server/reporting/account-ledger");

    const cut = await accountLedger(t.company.id, bank.id, { allEntriesCap: 2, includeAll: true });
    expect(cut.truncated).toBe(true);
    expect(cut.allEntries).toHaveLength(2);
    expect(cut.totalCount).toBe(3);
    expect(cut.closingBalance).toBe(60);

    const noExport = await accountLedger(t.company.id, bank.id, { allEntriesCap: 2 });
    expect(noExport.allEntries).toEqual([]);
    expect(noExport.truncated).toBe(false);
    expect(noExport.totalCount).toBe(3);

    const exact = await accountLedger(t.company.id, bank.id, {
      allEntriesCap: 3,
      includeAll: true,
    });
    expect(exact.truncated).toBe(false);
    expect(exact.allEntries).toHaveLength(3);
  });
});
