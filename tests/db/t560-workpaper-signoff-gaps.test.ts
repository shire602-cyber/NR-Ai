/**
 * T-560: gaps around workpaper sign-off after the quarter is closed (follow-up to T-557).
 * Covers the firm route, the maker-side moves that stay locked, and the journal count across
 * the whole prepared -> reviewed -> filed path.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const FROM = "2026-07-01";
const TO = "2026-09-30";

/** period_end is stored at 23:59:59.999Z (the next UAE day), so lock through the next month. */
async function hardLock(companyId: string, userId: string, through: string) {
  const { lockPeriod } = await import("../../server/services/month-end.service");
  await lockPeriod(companyId, through, userId, { lockType: "hard", lockScope: "through" });
}

async function journalCount(companyId: string) {
  return (
    await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1`,
      [companyId]
    )
  )[0].n;
}

/** Company-scoped fixture: maker `t` prepared the workpaper, `rv` is the second actor. */
async function preparedWorkpaper() {
  const t = await h.createTenant({
    companyColumns: {
      trn_vat_number: "100000000000003",
      emirate: "dubai",
      vat_filing_frequency: "Quarterly",
      vat_period_start_month: 1,
    },
  });
  const rv = await h.createSecondTenant();
  await h.sql(
    `INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, 'accountant')`,
    [t.company.id, rv.user.id]
  );
  const inv = await t.as.post(`/api/companies/${t.company.id}/invoices`, {
    customerName: "Acme LLC",
    date: "2026-08-10",
    placeOfSupplyEmirate: "dubai",
    lines: [{ description: "Std", quantity: 1, unitPrice: 1000, vatRate: 5 }],
  });
  expect(inv.status, inv.text).toBe(200);
  expect((await t.as.patch(`/api/invoices/${inv.body.id}/status`, { status: "sent" })).status).toBe(
    200
  );
  const wp = await t.as.post(`/api/companies/${t.company.id}/vat-workpapers`, {
    periodStart: FROM,
    periodEnd: TO,
  });
  expect(wp.status, wp.text).toBe(201);
  const base = `/api/companies/${t.company.id}/vat-workpapers/${wp.body.id}`;
  const prepared = await t.as.patch(`${base}/status`, { status: "prepared" });
  expect(prepared.status, prepared.text).toBe(200);
  return { t, rv, base };
}

describe("T-560 workpaper sign-off gaps", () => {
  it("firm route: prepared -> reviewed after a hard lock, with two firm actors", async () => {
    const owner = await h.createTenant({ name: "WpSignOwner", firmRole: "firm_owner" });
    const reviewer = await h.createTenant({ name: "WpSignReviewer" });
    await h.sql(`UPDATE users SET firm_role = 'reviewer' WHERE id = $1`, [reviewer.user.id]);
    const client = await owner.as.post("/api/firm/clients", { name: "WpSign Client LLC" });
    expect(client.status, client.text).toBe(201);
    const assigned = await owner.as.post(`/api/firm/clients/${client.body.id}/assign-staff`, {
      staffUserId: reviewer.user.id,
      action: "assign",
    });
    expect(assigned.status, assigned.text).toBe(200);

    const wp = await owner.as.post("/api/firm/vat-workpapers", {
      companyId: client.body.id,
      periodStart: FROM,
      periodEnd: TO,
    });
    expect(wp.status, wp.text).toBe(201);
    const path = `/api/firm/vat-workpapers/${wp.body.id}/status`;
    const prepared = await owner.as.patch(path, { status: "prepared" });
    expect(prepared.status, prepared.text).toBe(200);

    await hardLock(client.body.id, owner.user.id, "2026-10-31");
    const before = await journalCount(client.body.id);
    const reviewed = await reviewer.as.patch(path, { status: "reviewed" });
    expect(reviewed.status, reviewed.text).toBe(200);
    expect(reviewed.body.status).toBe("reviewed");
    expect(reviewed.body.reviewedBy).toBe(reviewer.user.id);
    expect(await journalCount(client.body.id)).toBe(before);
  });

  it("prepared -> draft after the lock is still refused with PERIOD_LOCKED", async () => {
    const { t, base } = await preparedWorkpaper();
    await hardLock(t.company.id, t.user.id, "2026-10-31");
    const back = await t.as.patch(`${base}/status`, { status: "draft" });
    expect(back.status, back.text).toBe(403);
    expect(back.body.code).toBe("PERIOD_LOCKED");
    const rows = await h.sql<{ status: string }>(
      `SELECT status FROM vat_workpapers WHERE company_id = $1`,
      [t.company.id]
    );
    expect(rows[0].status).toBe("prepared");
  });

  it("journal_entries count is unchanged across prepared -> reviewed -> filed", async () => {
    const { t, rv, base } = await preparedWorkpaper();
    await hardLock(t.company.id, t.user.id, "2026-10-31");
    const before = await journalCount(t.company.id);
    expect((await rv.as.patch(`${base}/status`, { status: "reviewed" })).status).toBe(200);
    expect(await journalCount(t.company.id)).toBe(before);
    expect((await t.as.post(`${base}/generate-return`, {})).status).toBe(200);
    const filed = await rv.as.patch(`${base}/status`, { status: "filed" });
    expect(filed.status, filed.text).toBe(200);
    expect(await journalCount(t.company.id)).toBe(before);
  });
});
