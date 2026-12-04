/**
 * T-288: a corporate tax return cannot be marked filed before its tax period has ended, and an
 * explicit filing date must fall after the period end (as VAT: PERIOD_IN_FUTURE and
 * validateFilingDate). The guard runs before the claim and before any provision posting.
 */
import { describe, expect, it } from "vitest";
import { uaeToday } from "../../shared/uae-date";
import { postJournalEntry, useHarness } from "./harness";

const h = useHarness();

function addDays(iso: string, days: number): string {
  const d = new Date(`${iso}T00:00:00.000Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/** Today in Dubai (UTC+4), the same day the service compares against. */
function dubaiToday(): string {
  return new Date(Date.now() + 4 * 3_600_000).toISOString().slice(0, 10);
}

async function setup(name: string, taxPeriodStart: string, taxPeriodEnd: string) {
  const t = await h.createTenant({ name });
  await postJournalEntry(t, {
    date: "2025-06-15",
    description: "Services",
    lines: [
      { code: "1040", debit: 1_000_000 },
      { code: "4020", credit: 1_000_000 },
    ],
  });
  await postJournalEntry(t, {
    date: "2025-07-10",
    description: "Rent",
    lines: [
      { code: "5010", debit: 300_000 },
      { code: "1020", credit: 300_000 },
    ],
  });
  const reviewer = await h.createSecondTenant({ name: `${name}Reviewer` });
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
    t.company.id,
    reviewer.user.id,
    "accountant",
  ]);
  const created = await t.as.post(`/api/companies/${t.company.id}/corporate-tax/returns`, {
    taxPeriodStart,
    taxPeriodEnd,
  });
  expect(created.status, created.text).toBe(201);
  const id = created.body.id as string;
  const base = `/api/corporate-tax/returns/${id}`;
  expect((await t.as.post(`${base}/transition`, { to: "computed" })).status).toBe(200);
  expect((await reviewer.as.post(`${base}/transition`, { to: "reviewed" })).status).toBe(200);
  return { t, id, base };
}

async function status(id: string) {
  const r = await h.sql<{ status: string }>(
    `SELECT status FROM corporate_tax_returns WHERE id = $1`,
    [id]
  );
  return r[0].status;
}

async function ctJournalCount(companyId: string, id: string) {
  const r = await h.sql<{ n: number }>(
    `SELECT count(*)::int AS n FROM journal_entries
      WHERE company_id = $1 AND source = 'corporate_tax' AND source_id = $2`,
    [companyId, id]
  );
  return r[0].n;
}

describe("T-288 corporate tax: file only after the period ends", () => {
  it("[T-288] a period ending tomorrow answers 422 CT_PERIOD_NOT_ENDED and posts nothing", async () => {
    const end = addDays(dubaiToday(), 1);
    const start = addDays(end, -364);
    const { t, id, base } = await setup("T288Open", start, end);

    const r = await t.as.post(`${base}/transition`, {
      to: "filed",
      filingReference: "FTA-T288-OPEN",
      postProvision: true,
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("CT_PERIOD_NOT_ENDED");
    expect(await status(id)).toBe("reviewed");
    expect(await ctJournalCount(t.company.id, id)).toBe(0);
  });

  it("[T-290] a period ending today in Dubai answers 422 CT_PERIOD_NOT_ENDED and posts nothing", async () => {
    const end = uaeToday();
    const start = addDays(end, -364);
    const { t, id, base } = await setup("T290Today", start, end);

    const r = await t.as.post(`${base}/transition`, {
      to: "filed",
      filingReference: "FTA-T290-TODAY",
      postProvision: true,
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("CT_PERIOD_NOT_ENDED");
    expect(await status(id)).toBe("reviewed");
    expect(await ctJournalCount(t.company.id, id)).toBe(0);
  });

  it("[T-290] an ended period filed with no filedOn succeeds", async () => {
    const { t, id, base } = await setup("T290NoDate", "2025-01-01", "2025-12-31");

    const r = await t.as.post(`${base}/transition`, {
      to: "filed",
      filingReference: "FTA-T290-NODATE",
      postProvision: true,
    });
    expect(r.status, r.text).toBe(200);
    expect(await status(id)).toBe("filed");
  });

  it("[T-288] filedOn equal to the period end answers 422 CT_FILING_DATE_BEFORE_PERIOD_END", async () => {
    const { t, id, base } = await setup("T288Same", "2025-01-01", "2025-12-31");

    const r = await t.as.post(`${base}/transition`, {
      to: "filed",
      filingReference: "FTA-T288-SAME",
      filedOn: "2025-12-31",
      postProvision: true,
    });
    expect(r.status, r.text).toBe(422);
    expect(r.body.code).toBe("CT_FILING_DATE_BEFORE_PERIOD_END");
    expect(await status(id)).toBe("reviewed");
    expect(await ctJournalCount(t.company.id, id)).toBe(0);
  });

  it("[T-288] a past period filed the day after it ends succeeds and posts one provision", async () => {
    const { t, id, base } = await setup("T288Past", "2025-01-01", "2025-12-31");

    const r = await t.as.post(`${base}/transition`, {
      to: "filed",
      filingReference: "FTA-T288-PAST",
      filedOn: "2026-01-01",
      postProvision: true,
    });
    expect(r.status, r.text).toBe(200);
    expect(await status(id)).toBe("filed");
    expect(typeof r.body.provisionEntryId).toBe("string");
    expect(await ctJournalCount(t.company.id, id)).toBe(1);
  });
});
