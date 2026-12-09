/**
 * T-793: acceptEngagementLetter and the first service invoice (ensureEngagement) both
 * select-then-insert the client's engagement. Both now take the company row lock first, so they
 * serialize with each other and with the service-scope upsert: one active engagement per firm.
 */
import { expect, it } from "vitest";
import { useHarness } from "./harness";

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
  await h.sql(`DELETE FROM engagements WHERE company_id = $1`, [cid]);

  async function sentLetter() {
    const created = await owner.as.post(`/api/firm/clients/${cid}/engagement-letters`, {
      title: "Bookkeeping engagement",
      feeAmount: 1500,
      billingCycle: "monthly",
      services: "Bookkeeping",
    });
    expect(created.status, created.text).toBe(201);
    const id = created.body.letter.id as string;
    expect((await owner.as.post(`/api/firm/engagement-letters/${id}/send`)).status).toBe(200);
    return id;
  }
  const accept = (letterId: string) =>
    client.as.post(`/api/companies/${cid}/engagement-letters/${letterId}/respond`, {
      decision: "accept",
      typedName: "Client Owner",
    });
  async function logTime() {
    const res = await owner.as.post("/api/firm/time-entries", {
      companyId: cid,
      entryDate: "2026-11-01",
      minutes: 60,
      hourlyRate: 400,
    });
    expect(res.status, res.text).toBe(201);
  }
  const billWip = () => owner.as.post(`/api/firm/clients/${cid}/bill-wip`, {});
  const active = () =>
    h.sql<{ id: string }>(
      `SELECT id FROM engagements WHERE company_id = $1 AND status = 'active'`,
      [cid]
    );
  return { sentLetter, accept, logTime, billWip, active };
}

it("first service invoice then letter accept reuse one engagement", async () => {
  const s = await setup("T793Seq");
  await s.logTime();
  const bill = await s.billWip();
  expect(bill.status, bill.text).toBe(201);
  const [created] = await s.active();
  expect(created).toBeDefined();
  const res = await s.accept(await s.sentLetter());
  expect(res.status, res.text).toBe(200);
  const rows = await s.active();
  expect(rows).toHaveLength(1);
  expect(rows[0].id).toBe(created.id);
});

it("letter accept then first service invoice reuse one engagement", async () => {
  const s = await setup("T793Seq2");
  expect((await s.accept(await s.sentLetter())).status).toBe(200);
  const [created] = await s.active();
  await s.logTime();
  expect((await s.billWip()).status).toBe(201);
  const rows = await s.active();
  expect(rows).toHaveLength(1);
  expect(rows[0].id).toBe(created.id);
});

it("concurrent letter accept and first service invoice leave exactly one active engagement", async (ctx) => {
  ctx.skip(!h.concurrencySupported);
  for (let i = 0; i < 3; i++) {
    const s = await setup(`T793Race${i}`);
    await s.logTime();
    const letterId = await s.sentLetter();
    const [accepted, billed] = await Promise.all([s.accept(letterId), s.billWip()]);
    expect(accepted.status, accepted.text).toBe(200);
    expect(billed.status, billed.text).toBe(201);
    expect(await s.active()).toHaveLength(1);
  }
});
