import { expect, it, vi } from "vitest";
import { useHarness } from "./harness";

const sheets = vi.hoisted(() => ({ exportJournalEntriesToSheet: vi.fn() }));
vi.mock("../../server/integrations/googleSheets", () => ({
  isGoogleSheetsConnected: vi.fn(async () => true),
  ...sheets,
}));

const h = useHarness();

/** N entries, two lines each; dates cycle over 5 days so the (date, id) keyset has ties. */
async function seed(companyId: string, userId: string, entries: number) {
  const [acct] = await h.sql(`SELECT id FROM accounts WHERE company_id = $1 LIMIT 1`, [companyId]);
  await h.sql(
    `INSERT INTO journal_entries (company_id, entry_number, date, memo, status, created_by)
     SELECT $1::uuid, 'T209-' || g, timestamp '2026-03-01' + ((g % 5) || ' days')::interval, 'm' || g, 'posted', $3::uuid
     FROM generate_series(1, $2::int) g`,
    [companyId, entries, userId]
  );
  await h.sql(
    `INSERT INTO journal_lines (entry_id, account_id, debit, credit)
     SELECT e.id, $2::uuid, 100, 0 FROM journal_entries e WHERE e.company_id = $1::uuid
     UNION ALL
     SELECT e.id, $2::uuid, 0, 100 FROM journal_entries e WHERE e.company_id = $1::uuid`,
    [companyId, acct.id]
  );
}

it("T-209: Sheets journal export pages by keyset and returns every entry once, in date/id order", async () => {
  const t = await h.createTenant();
  await seed(t.company.id, t.user.id, 23);
  const { loadJournalForSheetsExport } =
    await import("../../server/services/sheets-journal-export");
  const { storage } = await import("../../server/storage");
  const loader = vi.spyOn(storage, "getJournalEntriesByCompanyId");
  const out = await loadJournalForSheetsExport(t.company.id, { pageSize: 5 });
  expect(out.entries).toHaveLength(23);
  expect(loader.mock.calls.length).toBeGreaterThan(1);
  for (const call of loader.mock.calls) expect(call[1]?.limit).toBe(5);
  expect(new Set(out.entries.map((e) => e.id)).size).toBe(23);
  const keys = out.entries.map((e) => `${e.date.toISOString()}|${e.id}`);
  expect(keys).toEqual([...keys].sort().reverse());
  for (const e of out.entries) expect(out.linesByEntryId.get(e.id)).toHaveLength(2);
  loader.mockRestore();
});

it("T-209: the route exports all rows and the loader refuses above the line cap with 422", async () => {
  const t = await h.createTenant();
  await seed(t.company.id, t.user.id, 12);
  sheets.exportJournalEntriesToSheet.mockResolvedValue({ spreadsheetId: "s", url: "u" });
  const ok = await t.as.post("/api/integrations/google-sheets/export/journal-entries", {
    companyId: t.company.id,
  });
  expect(ok.status, ok.text).toBe(200);
  expect(ok.body.recordCount).toBe(12);
  const sent = sheets.exportJournalEntriesToSheet.mock.calls[0][0];
  expect(sent).toHaveLength(12);
  expect(sent.map((e: { entryNumber: number }) => e.entryNumber)).toEqual(
    Array.from({ length: 12 }, (_, i) => i + 1)
  );

  const { loadJournalForSheetsExport } =
    await import("../../server/services/sheets-journal-export");
  await expect(
    loadJournalForSheetsExport(t.company.id, { pageSize: 5, maxLines: 20 })
  ).rejects.toMatchObject({ statusCode: 422, code: "SHEETS_EXPORT_TOO_LARGE" });
});
