/**
 * T-395: accepting an engagement letter must keep an existing engagement's nextBillingDate
 * (a reset to today double-bills or skips a cycle in runRecurringBilling). A new engagement
 * still gets the initial date (the Dubai day of acceptance).
 */
import { afterEach, expect, it } from "vitest";
import { freezeTime, useHarness } from "./harness";

process.env.FIRM_SELF_SIGNUP = "true";
const h = useHarness();

let thaw: (() => void) | null = null;
afterEach(() => {
  thaw?.();
  thaw = null;
});

const NOW = "2026-12-10T08:00:00Z";
const EXISTING_DATE = "2026-12-05";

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
  async function acceptLetter(feeAmount: number, billingCycle: string) {
    const created = await owner.as.post(`/api/firm/clients/${cid}/engagement-letters`, {
      title: "Bookkeeping engagement",
      feeAmount,
      billingCycle,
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
    return id as string;
  }
  async function engagement() {
    const rows = await h.sql<{ id: string; d: string; cycle: string; fee: string }>(
      `SELECT id, to_char(next_billing_date::date, 'YYYY-MM-DD') AS d,
              billing_cycle AS cycle, monthly_fee::text AS fee
         FROM engagements WHERE company_id = $1`,
      [cid]
    );
    expect(rows).toHaveLength(1);
    return rows[0];
  }
  return { owner, cid, acceptLetter, engagement };
}

it("a new engagement gets the normal initial date (Dubai day of acceptance)", async () => {
  thaw = freezeTime(NOW);
  const s = await setup("New");
  await s.acceptLetter(1500, "monthly");
  const eng = await s.engagement();
  expect(eng.d).toBe("2026-12-10");
  expect(eng.cycle).toBe("monthly");
});

it("renewal letter keeps the existing nextBillingDate and bills exactly one cycle", async () => {
  thaw = freezeTime(NOW);
  const s = await setup("Renew");
  await s.acceptLetter(1500, "monthly");
  await h.sql(`UPDATE engagements SET next_billing_date = $2 WHERE company_id = $1`, [
    s.cid,
    EXISTING_DATE,
  ]);

  await s.acceptLetter(2000, "monthly");
  const eng = await s.engagement();
  expect(eng.d).toBe(EXISTING_DATE);
  expect(Number(eng.fee)).toBe(2000);

  const run1 = await s.owner.as.post("/api/firm/billing/run-recurring", {});
  expect(run1.status, run1.text).toBe(200);
  const run2 = await s.owner.as.post("/api/firm/billing/run-recurring", {});
  expect(run2.status, run2.text).toBe(200);
  expect(run2.body.created).toBe(0);

  const inv = await h.sql<{
    source_key: string;
    subtotal_aed: string;
    vat_aed: string;
    total_aed: string;
  }>(
    `SELECT source_key, subtotal::text AS subtotal_aed, vat_amount::text AS vat_aed, total::text AS total_aed FROM service_invoices WHERE company_id = $1 AND source = 'recurring'`,
    [s.cid]
  );
  expect(inv).toHaveLength(1);
  expect(inv[0].source_key).toBe(`recurring:${eng.id}:${EXISTING_DATE}`);
  // The renewed fee (2000.00 + 5% VAT) bills the overdue period.
  expect(Number(inv[0].subtotal_aed)).toBe(2000);
  expect(Number(inv[0].vat_aed)).toBe(100);
  expect(Number(inv[0].total_aed)).toBe(2100);
  expect((await s.engagement()).d).toBe("2027-01-05");
});

it("a billing-cycle change keeps the date; the next run advances by the new cycle", async () => {
  thaw = freezeTime(NOW);
  const s = await setup("Cycle");
  await s.acceptLetter(1500, "monthly");
  await h.sql(`UPDATE engagements SET next_billing_date = $2 WHERE company_id = $1`, [
    s.cid,
    EXISTING_DATE,
  ]);

  await s.acceptLetter(1500, "quarterly");
  const eng = await s.engagement();
  expect(eng.d).toBe(EXISTING_DATE);
  expect(eng.cycle).toBe("quarterly");

  const run = await s.owner.as.post("/api/firm/billing/run-recurring", {});
  expect(run.status, run.text).toBe(200);
  expect((await s.engagement()).d).toBe("2027-03-05");
});

it("accepting after a run advanced the date never moves it back", async () => {
  thaw = freezeTime(NOW);
  const s = await setup("Stale");
  await s.acceptLetter(1500, "monthly");
  await h.sql(`UPDATE engagements SET next_billing_date = $2 WHERE company_id = $1`, [
    s.cid,
    EXISTING_DATE,
  ]);
  expect((await s.owner.as.post("/api/firm/billing/run-recurring", {})).status).toBe(200);
  expect((await s.engagement()).d).toBe("2027-01-05");
  await s.acceptLetter(1800, "monthly");
  expect((await s.engagement()).d).toBe("2027-01-05");
});
