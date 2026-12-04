/**
 * T-432: a firm can correct the rate on an unbilled time entry or write it off, and billWip, the WIP
 * report and the unrated count share one billable predicate. Practice-side only: no journal entries.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

process.env.FIRM_SELF_SIGNUP = "true";

const h = useHarness();
const TRN = "100000000000003";

async function setup(name: string) {
  const owner = await h.createTenant({ name, firmRole: "firm_owner" });
  const r = await owner.as.post("/api/firm/clients", { name: `${name} Client`, trnVatNumber: TRN });
  expect(r.status, r.text).toBe(201);
  return { owner, cid: r.body.id as string };
}

async function log(owner: Tenant, companyId: string, day: string, minutes: number, rate: number) {
  const t = await owner.as.post("/api/firm/time-entries", {
    companyId,
    entryDate: day,
    minutes,
    hourlyRate: rate,
    description: "Work",
  });
  expect(t.status, t.text).toBe(201);
  return t.body.entry.id as string;
}

const wipOf = async (owner: Tenant, cid: string) =>
  (await owner.as.get("/api/firm/wip")).body.clients.find(
    (c: { companyId: string }) => c.companyId === cid
  );

const journals = async () =>
  (await h.sql<{ n: number }>(`SELECT count(*)::int AS n FROM journal_entries`))[0].n;

describe("T-432 time entry rate correction and write-off", () => {
  it("fixing the rate makes the entry billable and billWip bills it", async () => {
    const { owner, cid } = await setup("RateFix");
    const unrated = await log(owner, cid, "2026-11-01", 90, 0);
    const journalsBefore = await journals();
    expect(await wipOf(owner, cid)).toMatchObject({ unratedMinutes: 90, wipValue: "0.00" });
    const stuck = await owner.as.post(`/api/firm/clients/${cid}/bill-wip`, {});
    expect(stuck.status).toBe(409);
    expect(stuck.body.code).toBe("NO_BILLABLE_RATE");

    const fixed = await owner.as.patch(`/api/firm/time-entries/${unrated}/rate`, {
      hourlyRate: 200,
    });
    expect(fixed.status, fixed.text).toBe(200);
    expect(fixed.body.valueFils).toBe(30000);
    expect(Number(fixed.body.entry.hourlyRate)).toBe(200);
    expect(await wipOf(owner, cid)).toMatchObject({ unratedMinutes: 0, wipValue: "300.00" });

    const bill = await owner.as.post(`/api/firm/clients/${cid}/bill-wip`, {});
    expect(bill.status, bill.text).toBe(201);
    expect(bill.body.entriesBilled).toBe(1);
    expect(Number(bill.body.invoice.subtotal)).toBe(300);
    expect(await journals()).toBe(journalsBefore);

    // Once billed the entry can no longer change.
    const again = await owner.as.patch(`/api/firm/time-entries/${unrated}/rate`, {
      hourlyRate: 500,
    });
    expect(again.status).toBe(409);
    expect(again.body.code).toBe("TIME_ENTRY_ALREADY_BILLED");
    const wo = await owner.as.post(`/api/firm/time-entries/${unrated}/write-off`, {});
    expect(wo.status).toBe(409);
    expect(wo.body.code).toBe("TIME_ENTRY_ALREADY_BILLED");
    const [row] = await h.sql<{ hourly_rate: string; status: string }>(
      `SELECT hourly_rate, status FROM firm_time_entries WHERE id = $1`,
      [unrated]
    );
    expect(row.status).toBe("billed");
    expect(Number(row.hourly_rate)).toBe(200);
  });

  it("a write-off removes the entry from WIP and unratedMinutes but keeps the row", async () => {
    const { owner, cid } = await setup("WriteOff");
    const unrated = await log(owner, cid, "2026-11-01", 45, 0);
    await log(owner, cid, "2026-11-02", 60, 400);
    expect(await wipOf(owner, cid)).toMatchObject({
      unbilledMinutes: 105,
      unratedMinutes: 45,
      wipValue: "400.00",
    });
    const journalsBefore = await journals();

    const wo = await owner.as.post(`/api/firm/time-entries/${unrated}/write-off`, {});
    expect(wo.status, wo.text).toBe(200);
    expect(wo.body.entry).toMatchObject({ id: unrated, status: "written_off", billable: false });

    expect(await wipOf(owner, cid)).toMatchObject({
      unbilledMinutes: 60,
      unratedMinutes: 0,
      wipValue: "400.00",
    });
    const [kept] = await h.sql<{ status: string; minutes: number }>(
      `SELECT status, minutes FROM firm_time_entries WHERE id = $1`,
      [unrated]
    );
    expect(kept).toMatchObject({ status: "written_off", minutes: 45 });

    // A written-off entry cannot be re-rated or written off twice, and billWip skips it.
    const rate = await owner.as.patch(`/api/firm/time-entries/${unrated}/rate`, {
      hourlyRate: 100,
    });
    expect(rate.status).toBe(409);
    expect(rate.body.code).toBe("TIME_ENTRY_WRITTEN_OFF");
    const bill = await owner.as.post(`/api/firm/clients/${cid}/bill-wip`, {});
    expect(bill.status, bill.text).toBe(201);
    expect(bill.body.entriesBilled).toBe(1);
    expect(bill.body.unratedMinutes).toBe(0);
    expect(await journals()).toBe(journalsBefore);
  });

  it("rejects bad bodies and ids", async () => {
    const { owner, cid } = await setup("Validation");
    const id = await log(owner, cid, "2026-11-01", 30, 0);
    for (const body of [
      { hourlyRate: 0 },
      { hourlyRate: -5 },
      {},
      { hourlyRate: 10, minutes: 1 },
    ]) {
      const r = await owner.as.patch(`/api/firm/time-entries/${id}/rate`, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
    }
    const bad = await owner.as.patch(`/api/firm/time-entries/not-an-id/rate`, { hourlyRate: 10 });
    expect([400, 404]).toContain(bad.status);
    const extra = await owner.as.post(`/api/firm/time-entries/${id}/write-off`, { x: 1 });
    expect(extra.status).toBe(400);
  });

  it("another firm gets 404 and the entry is untouched", async () => {
    const { owner, cid } = await setup("Isolation");
    const other = await h.createTenant({ name: "OtherFirmUser" });
    const [firmB] = await h.sql<{ id: string }>(
      `INSERT INTO firms (name, slug, status, is_nr) VALUES ('T432 Other Firm', 't432-other', 'active', false) RETURNING id`
    );
    await h.sql(`INSERT INTO firm_members (firm_id, user_id, role) VALUES ($1, $2, 'firm_owner')`, [
      firmB.id,
      other.user.id,
    ]);
    const [foreign] = await h.sql<{ id: string }>(
      `INSERT INTO firm_time_entries (firm_id, company_id, user_id, entry_date, minutes, billable, hourly_rate, status)
       VALUES ($1, $2, $3, '2026-11-01', 30, true, 0, 'logged') RETURNING id`,
      [firmB.id, other.company.id, other.user.id]
    );
    const rate = await owner.as.patch(`/api/firm/time-entries/${foreign.id}/rate`, {
      hourlyRate: 100,
    });
    expect(rate.status, rate.text).toBe(404);
    const wo = await owner.as.post(`/api/firm/time-entries/${foreign.id}/write-off`, {});
    expect(wo.status, wo.text).toBe(404);
    const missing = await owner.as.post(
      `/api/firm/time-entries/00000000-0000-4000-8000-0000000000aa/write-off`,
      {}
    );
    expect(missing.status).toBe(404);
    const [row] = await h.sql<{ status: string; hourly_rate: string }>(
      `SELECT status, hourly_rate FROM firm_time_entries WHERE id = $1`,
      [foreign.id]
    );
    expect(row.status).toBe("logged");
    expect(Number(row.hourly_rate)).toBe(0);
    expect(cid).toBeTruthy();
  });

  it("rate below 1 fil is a 400 and the entry is untouched", async () => {
    const { owner, cid } = await setup("SubFils");
    const id = await log(owner, cid, "2026-11-01", 30, 0);
    const r = await owner.as.patch(`/api/firm/time-entries/${id}/rate`, { hourlyRate: 0.004 });
    expect(r.status, r.text).toBe(400);
    const [row] = await h.sql<{ hourly_rate: string }>(
      `SELECT hourly_rate FROM firm_time_entries WHERE id = $1`,
      [id]
    );
    expect(Number(row.hourly_rate)).toBe(0);
  });

  it("a non-billable entry cannot be written off and stays out of unbilledMinutes", async () => {
    const { owner, cid } = await setup("NonBillable");
    const t = await owner.as.post("/api/firm/time-entries", {
      companyId: cid,
      entryDate: "2026-11-01",
      minutes: 50,
      hourlyRate: 100,
      billable: false,
      description: "Internal",
    });
    expect(t.status, t.text).toBe(201);
    await log(owner, cid, "2026-11-02", 60, 100);
    const wo = await owner.as.post(`/api/firm/time-entries/${t.body.entry.id}/write-off`, {});
    expect(wo.status, wo.text).toBe(409);
    expect(wo.body.code).toBe("TIME_ENTRY_NOT_BILLABLE");
    const [row] = await h.sql<{ status: string }>(
      `SELECT status FROM firm_time_entries WHERE id = $1`,
      [t.body.entry.id]
    );
    expect(row.status).toBe("logged");
    expect(await wipOf(owner, cid)).toMatchObject({ unbilledMinutes: 60, wipValue: "100.00" });
  });

  it("a rated write-off stays in the realisation denominator", async () => {
    const { owner, cid } = await setup("Realisation");
    const a = await log(owner, cid, "2026-11-01", 60, 100);
    await log(owner, cid, "2026-11-02", 60, 100);
    const bill = await owner.as.post(`/api/firm/clients/${cid}/bill-wip`, {});
    expect(bill.status, bill.text).toBe(201);
    const c = await log(owner, cid, "2026-11-03", 60, 100);
    const wo = await owner.as.post(`/api/firm/time-entries/${c}/write-off`, {});
    expect(wo.status, wo.text).toBe(200);
    expect(a).toBeTruthy();
    expect(await wipOf(owner, cid)).toMatchObject({
      writtenOffValue: "100.00",
      realisationRate: 0.6667,
    });
  });

  it("a preparer cannot write off, edits only their own entry's rate, and only on assigned clients", async () => {
    const { owner, cid } = await setup("Preparer");
    const prep = await h.createTenant({ name: "T432 Prep" });
    await h.sql(`UPDATE users SET firm_role = 'preparer' WHERE id = $1`, [prep.user.id]);
    const stranger = await h.createTenant({ name: "T432 Stranger" });
    await h.sql(`UPDATE users SET firm_role = 'preparer' WHERE id = $1`, [stranger.user.id]);
    const asg = await owner.as.post(`/api/firm/clients/${cid}/assign-staff`, {
      staffUserId: prep.user.id,
      action: "assign",
    });
    expect(asg.status, asg.text).toBe(200);

    const colleague = await log(owner, cid, "2026-11-01", 30, 0);
    const mine = await log(prep, cid, "2026-11-02", 30, 0);

    const wo = await prep.as.post(`/api/firm/time-entries/${mine}/write-off`, {});
    expect(wo.status, wo.text).toBe(403);
    expect(wo.body.code).toBe("FIRM_PERMISSION_DENIED");

    const own = await prep.as.patch(`/api/firm/time-entries/${mine}/rate`, { hourlyRate: 150 });
    expect(own.status, own.text).toBe(200);
    const other = await prep.as.patch(`/api/firm/time-entries/${colleague}/rate`, {
      hourlyRate: 150,
    });
    expect(other.status, other.text).toBe(404);
    expect(other.body.code).toBe("TIME_ENTRY_NOT_FOUND");

    const out = await stranger.as.patch(`/api/firm/time-entries/${colleague}/rate`, {
      hourlyRate: 150,
    });
    expect(out.status, out.text).toBe(404);

    // A billing manager may correct a colleague's entry.
    const byOwner = await owner.as.patch(`/api/firm/time-entries/${mine}/rate`, {
      hourlyRate: 175,
    });
    expect(byOwner.status, byOwner.text).toBe(200);
    const [row] = await h.sql<{ hourly_rate: string }>(
      `SELECT hourly_rate FROM firm_time_entries WHERE id = $1`,
      [colleague]
    );
    expect(Number(row.hourly_rate)).toBe(0);
  });

  it("a role without firm.time.track gets 403", async () => {
    const { owner, cid } = await setup("Rbac");
    const id = await log(owner, cid, "2026-11-01", 30, 0);
    const viewer = await h.createTenant({ name: "RbacViewer" });
    await h.sql(`UPDATE users SET firm_role = 'viewer' WHERE id = $1`, [viewer.user.id]);
    const rate = await viewer.as.patch(`/api/firm/time-entries/${id}/rate`, { hourlyRate: 100 });
    expect(rate.status, rate.text).toBe(403);
    const wo = await viewer.as.post(`/api/firm/time-entries/${id}/write-off`, {});
    expect(wo.status, wo.text).toBe(403);
    const [row] = await h.sql<{ status: string }>(
      `SELECT status FROM firm_time_entries WHERE id = $1`,
      [id]
    );
    expect(row.status).toBe("logged");
  });
  it("an unassigned preparer gets 404 on their own entry; assigned, the same call succeeds", async () => {
    const { owner, cid } = await setup("Unassigned");
    const prep = await h.createTenant({ name: "T432 Unassigned Prep" });
    await h.sql(`UPDATE users SET firm_role = 'preparer' WHERE id = $1`, [prep.user.id]);
    const assign = (action: "assign" | "unassign") =>
      owner.as.post(`/api/firm/clients/${cid}/assign-staff`, { staffUserId: prep.user.id, action });
    expect((await assign("assign")).status).toBe(200);
    const mine = await log(prep, cid, "2026-11-02", 30, 0);

    // Own entry, own permission, same preparer: only the client assignment changes.
    expect((await assign("unassign")).status).toBe(200);
    const blocked = await prep.as.patch(`/api/firm/time-entries/${mine}/rate`, { hourlyRate: 150 });
    expect(blocked.status, blocked.text).toBe(404);
    expect(blocked.body.code).toBe("TIME_ENTRY_NOT_FOUND");
    const [untouched] = await h.sql<{ hourly_rate: string }>(
      `SELECT hourly_rate FROM firm_time_entries WHERE id = $1`,
      [mine]
    );
    expect(Number(untouched.hourly_rate)).toBe(0);

    expect((await assign("assign")).status).toBe(200);
    const ok = await prep.as.patch(`/api/firm/time-entries/${mine}/rate`, { hourlyRate: 150 });
    expect(ok.status, ok.text).toBe(200);
    expect(Number(ok.body.entry.hourlyRate)).toBe(150);
  });

  it("a reprice audits previousHourlyRate and does not return it in the response", async () => {
    const { owner, cid } = await setup("AuditPrev");
    const id = await log(owner, cid, "2026-11-01", 60, 80);
    const r = await owner.as.patch(`/api/firm/time-entries/${id}/rate`, { hourlyRate: 120 });
    expect(r.status, r.text).toBe(200);
    expect(r.body).not.toHaveProperty("previousHourlyRate");
    expect(r.text).not.toContain("previousHourlyRate");
    const rows = await h.sql<{ details: string }>(
      `SELECT details FROM audit_logs WHERE action = 'firm_time_entry_rate' AND resource_id = $1`,
      [id]
    );
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0].details)).toMatchObject({
      previousHourlyRate: 80,
      hourlyRate: 120,
      companyId: cid,
    });
  });

  it("a client whose only rows are zero-value written-off entries is left out of WIP", async () => {
    const { owner, cid } = await setup("ZeroWo");
    const id = await log(owner, cid, "2026-11-01", 30, 0);
    expect(await wipOf(owner, cid)).toMatchObject({ unratedMinutes: 30 });
    const wo = await owner.as.post(`/api/firm/time-entries/${id}/write-off`, {});
    expect(wo.status, wo.text).toBe(200);
    expect(await wipOf(owner, cid)).toBeUndefined();
  });
});
