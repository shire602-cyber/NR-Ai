/**
 * T-439: accepting an engagement letter must find a paused (on_hold) engagement instead of
 * creating a second one, resume it, and resolve duplicates deterministically. A terminated
 * engagement is closed for good, so a new one is created.
 */
import { expect, it } from "vitest";
import { freezeTime, useHarness } from "./harness";

process.env.FIRM_SELF_SIGNUP = "true";
const h = useHarness();

async function setup(name: string) {
  const owner = await h.createTenant({ name: `${name}Firm`, firmRole: "firm_owner" });
  const client = await h.createTenant({ name: `${name}Client` });
  const cid = client.company.id;
  const invite = await owner.as.post("/api/firm/client-links", { inviteeEmail: client.email });
  expect(invite.status, invite.text).toBe(201);
  const joined = await client.as.post(`/api/firm-invitations/${invite.body.link.id}/accept`, {
    companyId: cid,
  });
  expect(joined.status, joined.text).toBe(200);
  async function acceptLetter(feeAmount: number) {
    const created = await owner.as.post(`/api/firm/clients/${cid}/engagement-letters`, {
      title: "Bookkeeping engagement",
      feeAmount,
      billingCycle: "monthly",
      services: "Bookkeeping",
    });
    expect(created.status, created.text).toBe(201);
    const id = created.body.letter.id;
    expect((await owner.as.post(`/api/firm/engagement-letters/${id}/send`)).status).toBe(200);
    const res = await client.as.post(`/api/companies/${cid}/engagement-letters/${id}/respond`, {
      decision: "accept",
      typedName: "Client Owner",
    });
    expect(res.status, res.text).toBe(200);
    return res.body;
  }
  const engagements = () =>
    h.sql<{ id: string; status: string; fee: string }>(
      `SELECT id, status, monthly_fee::text AS fee FROM engagements
        WHERE company_id = $1 ORDER BY created_at, id`,
      [cid]
    );
  return { owner, cid, acceptLetter, engagements };
}

it("a paused engagement is updated and resumed, no second row", async () => {
  const s = await setup("Paused");
  await s.acceptLetter(1500);
  const [first] = await s.engagements();
  await h.sql(`UPDATE engagements SET status = 'on_hold' WHERE id = $1`, [first.id]);

  await s.acceptLetter(2000);
  const rows = await s.engagements();
  expect(rows).toHaveLength(1);
  expect(rows[0].id).toBe(first.id);
  expect(rows[0].status).toBe("active");
  expect(Number(rows[0].fee)).toBe(2000);
});

it("resuming a paused engagement restarts billing from today, not the held periods", async () => {
  const thaw = freezeTime("2026-12-10T08:00:00Z");
  try {
    const s = await setup("Resume");
    await s.acceptLetter(1500);
    const [first] = await s.engagements();
    await h.sql(
      `UPDATE engagements SET status = 'on_hold', next_billing_date = '2026-08-05' WHERE id = $1`,
      [first.id]
    );
    await s.acceptLetter(2000);
    const dates = await h.sql<{ d: string }>(
      `SELECT to_char(next_billing_date::date, 'YYYY-MM-DD') AS d FROM engagements WHERE id = $1`,
      [first.id]
    );
    expect(dates[0].d).toBe("2026-12-10");

    const run = await s.owner.as.post("/api/firm/billing/run-recurring", {});
    expect(run.status, run.text).toBe(200);
    const inv = await h.sql<{ source_key: string }>(
      `SELECT source_key FROM service_invoices WHERE company_id = $1 AND source = 'recurring'`,
      [s.cid]
    );
    expect(inv).toHaveLength(1);
    expect(inv[0].source_key).toBe(`recurring:${first.id}:2026-12-10`);
  } finally {
    thaw();
  }
});

it("duplicate candidates always resolve to the same row (active first, then newest)", async () => {
  const s = await setup("Dupes");
  await s.acceptLetter(1500);
  const [first] = await s.engagements();
  await h.sql(
    `INSERT INTO engagements (company_id, firm_id, engagement_type, status, start_date, created_at)
     SELECT company_id, firm_id, engagement_type, 'on_hold', start_date, created_at + interval '1 day'
       FROM engagements WHERE id = $1`,
    [first.id]
  );
  // The newer row is on_hold; the active one wins.
  await s.acceptLetter(1600);
  let rows = await s.engagements();
  expect(rows).toHaveLength(2);
  expect(Number(rows.find((r) => r.id === first.id)!.fee)).toBe(1600);
  const other = rows.find((r) => r.id !== first.id)!;
  expect(other.status).toBe("on_hold");

  // Both active: the newest wins every time.
  await h.sql(`UPDATE engagements SET status = 'active' WHERE id = $1`, [other.id]);
  await s.acceptLetter(1700);
  await s.acceptLetter(1800);
  rows = await s.engagements();
  expect(rows).toHaveLength(2);
  expect(Number(rows.find((r) => r.id === other.id)!.fee)).toBe(1800);
  expect(Number(rows.find((r) => r.id === first.id)!.fee)).toBe(1600);
});

it("a terminated engagement is not reused; a new one is created", async () => {
  const s = await setup("Ended");
  await s.acceptLetter(1500);
  const [first] = await s.engagements();
  await h.sql(`UPDATE engagements SET status = 'terminated' WHERE id = $1`, [first.id]);

  await s.acceptLetter(2000);
  const rows = await s.engagements();
  expect(rows).toHaveLength(2);
  expect(rows.find((r) => r.id === first.id)!.status).toBe("terminated");
  const created = rows.find((r) => r.id !== first.id)!;
  expect(created.status).toBe("active");
  const linked = await h.sql<{ engagement_id: string }>(
    `SELECT engagement_id FROM firm_engagement_letters WHERE company_id = $1
      ORDER BY created_at DESC LIMIT 1`,
    [s.cid]
  );
  expect(linked[0].engagement_id).toBe(created.id);
});
