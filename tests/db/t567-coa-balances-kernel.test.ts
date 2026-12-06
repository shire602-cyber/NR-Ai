/**
 * T-567: accounts-with-balances reads the reporting kernel: closing entries are excluded, dates
 * are UAE calendar dates, and the figures tie to the trial balance.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, postJournalEntry, useHarness } from "./harness";

const h = useHarness();

type Row = {
  account: { id: string };
  balance: number;
  debitTotal: number;
  creditTotal: number;
};

describe("T-567: chart of accounts balances through the reporting kernel", () => {
  it("[T-567] survives a year-end close, matches the trial balance and respects dates", async () => {
    const t = await h.createTenant();
    const income = await accountByCode(t, "4020");
    const bank = await accountByCode(t, "1020");
    for (const [date, amount] of [
      ["2026-03-15", 100],
      ["2026-06-10", 40],
    ] as const) {
      await postJournalEntry(t, {
        date,
        lines: [
          { code: "1020", debit: amount },
          { code: "4020", credit: amount },
        ],
      });
    }
    // Year-end close: zero the income account into equity.
    const closing = await postJournalEntry(t, {
      date: "2026-12-01",
      lines: [
        { code: "4020", debit: 140 },
        { code: "3020", credit: 140 },
      ],
    });
    await h.sql(`UPDATE journal_entries SET source = 'year_end_close' WHERE id = $1`, [closing.id]);

    const url = `/api/companies/${t.company.id}/accounts-with-balances`;
    const find = (rows: Row[], id: string) => rows.find((r) => r.account.id === id)!;

    const all = await t.as.get(url);
    expect(all.status, all.text).toBe(200);
    const inc = find(all.body, income.id);
    expect(inc.balance).toBe(140); // period turnover, not 0
    expect(inc.creditTotal).toBe(140);
    expect(inc.debitTotal).toBe(0);
    expect(find(all.body, bank.id).balance).toBe(140);

    const tb = await t.as.get(
      `/api/companies/${t.company.id}/reports/trial-balance?from=2026-01-01&to=2026-12-31&format=json`
    );
    const tbInc = (tb.body.rows as Array<{ accountId: string; balance: number }>).find(
      (r) => r.accountId === income.id
    );
    expect(Math.abs(tbInc!.balance)).toBe(inc.balance);

    const ranged = await t.as.get(`${url}?dateStart=2026-06-01&dateEnd=2026-06-30`);
    expect(ranged.status, ranged.text).toBe(200);
    expect(find(ranged.body, income.id).balance).toBe(40);
    expect(find(ranged.body, bank.id).balance).toBe(40);

    const bad = await t.as.get(`${url}?dateStart=nope&dateEnd=2026-06-30`);
    expect(bad.status).toBe(400);
  });
});
