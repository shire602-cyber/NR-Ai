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
    // T-600: a balance-sheet account is cumulative through `to` (the 03-15 receipt counts), like TB.
    expect(find(ranged.body, bank.id).balance).toBe(140);

    const bad = await t.as.get(`${url}?dateStart=nope&dateEnd=2026-06-30`);
    expect(bad.status).toBe(400);
  });
});

describe("T-600: accounts-with-balances aligned with the trial balance", () => {
  type TypedRow = Row & { account: { id: string; type: string } };

  it("[T-600] per-type sign: debit-normal and credit-normal accounts read positive", async () => {
    const t = await h.createTenant();
    // Asset (debit) / liability, equity, income (credit) / expense (debit), each with a natural entry.
    await postJournalEntry(t, {
      date: "2026-02-10",
      lines: [
        { code: "1020", debit: 500 },
        { code: "3020", credit: 500 },
      ],
    });
    await postJournalEntry(t, {
      date: "2026-02-11",
      lines: [
        { code: "1020", debit: 300 },
        { code: "4020", credit: 300 },
      ],
    });
    await postJournalEntry(t, {
      date: "2026-02-12",
      lines: [
        { code: "5010", debit: 120 },
        { code: "2030", credit: 120 },
      ],
    });
    const res = await t.as.get(`/api/companies/${t.company.id}/accounts-with-balances`);
    expect(res.status, res.text).toBe(200);
    const byCode = async (code: string) => {
      const a = await accountByCode(t, code);
      return (res.body as TypedRow[]).find((r) => r.account.id === a.id)!;
    };
    const asset = await byCode("1020");
    const equity = await byCode("3020");
    const income = await byCode("4020");
    const expense = await byCode("5010");
    const liability = await byCode("2030");
    expect(asset.account.type).toBe("asset");
    expect(liability.account.type).toBe("liability");
    expect(equity.account.type).toBe("equity");
    expect(income.account.type).toBe("income");
    expect(expense.account.type).toBe("expense");
    expect([asset.balance, asset.debitTotal, asset.creditTotal]).toEqual([800, 800, 0]);
    expect([expense.balance, expense.debitTotal, expense.creditTotal]).toEqual([120, 120, 0]);
    expect([liability.balance, liability.debitTotal, liability.creditTotal]).toEqual([120, 0, 120]);
    expect([equity.balance, equity.debitTotal, equity.creditTotal]).toEqual([500, 0, 500]);
    expect([income.balance, income.debitTotal, income.creditTotal]).toEqual([300, 0, 300]);
  });

  it("[T-600] ranged: balance-sheet accounts are cumulative through `to`, income excludes before `from`; post-dated entries are excluded", async () => {
    const t = await h.createTenant();
    const bank = await accountByCode(t, "1020");
    const income = await accountByCode(t, "4020");
    await postJournalEntry(t, {
      date: "2026-01-10",
      lines: [
        { code: "1020", debit: 100 },
        { code: "4020", credit: 100 },
      ],
    });
    await postJournalEntry(t, {
      date: "2026-03-10",
      lines: [
        { code: "1020", debit: 40 },
        { code: "4020", credit: 40 },
      ],
    });
    // Post-dated: the kernel refuses a future date, so post it normally and move it forward.
    const future = await postJournalEntry(t, {
      date: "2026-03-11",
      lines: [
        { code: "1020", debit: 7 },
        { code: "4020", credit: 7 },
      ],
    });
    await h.sql(`UPDATE journal_entries SET date = '2099-01-15T08:00:00Z' WHERE id = $1`, [
      future.id,
    ]);

    const url = `/api/companies/${t.company.id}/accounts-with-balances`;
    const find = (rows: Row[], id: string) => rows.find((r) => r.account.id === id)!;

    const ranged = await t.as.get(`${url}?dateStart=2026-03-01&dateEnd=2026-03-31`);
    expect(ranged.status, ranged.text).toBe(200);
    const rb = find(ranged.body, bank.id);
    expect([rb.balance, rb.debitTotal, rb.creditTotal]).toEqual([140, 140, 0]);
    const ri = find(ranged.body, income.id);
    expect([ri.balance, ri.debitTotal, ri.creditTotal]).toEqual([40, 0, 40]);

    // Unranged: through today, so the 2099 entry is out for every type.
    const all = await t.as.get(url);
    expect(all.status, all.text).toBe(200);
    expect(find(all.body, bank.id).balance).toBe(140);
    expect(find(all.body, income.id).balance).toBe(140);

    // Ties to the trial balance for the same range.
    const tb = await t.as.get(
      `/api/companies/${t.company.id}/reports/trial-balance?from=2026-03-01&to=2026-03-31&format=json`
    );
    expect(tb.status, tb.text).toBe(200);
    const tbRows = tb.body.rows as Array<{ accountId: string; balance: number }>;
    expect(tbRows.find((r) => r.accountId === bank.id)!.balance).toBe(rb.balance);
    expect(tbRows.find((r) => r.accountId === income.id)!.balance).toBe(ri.balance);
  });
});
