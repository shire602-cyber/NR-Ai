/**
 * T-335: two concurrent recurring-billing runs for the same engagement/period must not 500;
 * exactly one service invoice is created and the other run reports it skipped.
 */
import { expect, it } from "vitest";
import { useHarness } from "./harness";

process.env.FIRM_SELF_SIGNUP = "true";
const h = useHarness();

it("concurrent run-recurring calls create one invoice and never 500", async () => {
  const owner = await h.createTenant({ name: "RaceFirm", firmRole: "firm_owner" });
  const client = await h.createTenant({ name: "RaceClient" });
  const invite = await owner.as.post("/api/firm/client-links", { inviteeEmail: client.email });
  await client.as.post(`/api/firm-invitations/${invite.body.link.id}/accept`, {
    companyId: client.company.id,
  });
  const cid = client.company.id;
  const letter = await owner.as.post(`/api/firm/clients/${cid}/engagement-letters`, {
    title: "Bookkeeping engagement",
    feeAmount: 1500,
    billingCycle: "monthly",
    services: "Bookkeeping",
  });
  expect(letter.status, letter.text).toBe(201);
  expect(
    (await owner.as.post(`/api/firm/engagement-letters/${letter.body.letter.id}/send`)).status
  ).toBe(200);
  const accepted = await client.as.post(
    `/api/companies/${cid}/engagement-letters/${letter.body.letter.id}/respond`,
    { decision: "accept", typedName: "Client Owner" }
  );
  expect(accepted.status, accepted.text).toBe(200);

  const runs = await Promise.all(
    Array.from({ length: 4 }, () => owner.as.post("/api/firm/billing/run-recurring", {}))
  );
  for (const r of runs) expect(r.status, r.text).toBe(200);
  expect(runs.reduce((n, r) => n + Number(r.body.created), 0)).toBe(1);

  const rows = await h.sql(
    `SELECT id FROM service_invoices WHERE company_id = $1 AND source = 'recurring'`,
    [cid]
  );
  expect(rows).toHaveLength(1);
});
