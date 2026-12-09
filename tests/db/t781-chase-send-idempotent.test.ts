/**
 * T-781: the manual document-chase send is idempotent. Two concurrent or double-clicked
 * POST .../document-chases/send/:requirementId used to insert two document_chases rows (the second
 * read the first as history and escalated one level). The requirement row is now locked for the
 * send, so a repeat on the same Dubai day returns the chase already recorded (200) instead of
 * inserting another.
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

function daysAgo(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
}

async function setup(overdueDays = 20) {
  const { NR_FIRM_ID } = await import("../../server/services/firm/scope");
  const staff = await h.createTenant({ firmRole: "firm_owner" });
  const client = await h.createSecondTenant({ companyColumns: { company_type: "customer" } });
  await h.sql(
    `INSERT INTO firm_client_links (company_id, firm_id, status) VALUES ($1, $2, 'active')`,
    [client.company.id, NR_FIRM_ID]
  );
  const base = `/api/companies/${client.company.id}`;
  const r = await staff.as.post(`${base}/document-requirements`, {
    documentType: "trade_license",
    dueDate: daysAgo(overdueDays),
  });
  expect(r.status, r.text).toBe(201);
  return { staff, client, base, requirementId: r.body.id as string };
}

const chases = (requirementId: string) =>
  h.sql<{ chase_level: string }>(
    `SELECT chase_level FROM document_chases WHERE requirement_id = $1 ORDER BY sent_at`,
    [requirementId]
  );

describe("T-781: idempotent manual chase send", () => {
  it("a sequential double send records one chase and returns it the second time", async () => {
    const { staff, base, requirementId } = await setup();
    const url = `${base}/document-chases/send/${requirementId}`;
    const first = await staff.as.post(url, { channel: "whatsapp" });
    expect(first.status, first.text).toBe(201);
    expect(first.body.chase.chaseLevel).toBe("follow_up");
    const second = await staff.as.post(url, { channel: "whatsapp" });
    expect(second.status, second.text).toBe(200);
    expect(second.body.chase.id).toBe(first.body.chase.id);
    expect(Object.keys(second.body).sort()).toEqual(Object.keys(first.body).sort());
    expect(await chases(requirementId)).toEqual([{ chase_level: "follow_up" }]);
  });

  it("an explicit level already sent today is returned; a different level is recorded", async () => {
    const { staff, base, requirementId } = await setup();
    const url = `${base}/document-chases/send/${requirementId}`;
    const a = await staff.as.post(url, { overrideLevel: "friendly" });
    const b = await staff.as.post(url, { overrideLevel: "friendly" });
    const c = await staff.as.post(url, { overrideLevel: "urgent" });
    expect([a.status, b.status, c.status]).toEqual([201, 200, 201]);
    expect(b.body.chase.id).toBe(a.body.chase.id);
    expect((await chases(requirementId)).map((r) => r.chase_level).sort()).toEqual([
      "friendly",
      "urgent",
    ]);
  });

  it("another tenant's requirement is a 404 and records nothing", async () => {
    const { client, requirementId } = await setup();
    const other = await h.createTenant({ firmRole: "firm_owner" });
    const res = await other.as.post(
      `/api/companies/${other.company.id}/document-chases/send/${requirementId}`,
      { channel: "whatsapp" }
    );
    expect(res.status).toBe(404);
    const missing = await other.as.post(
      `/api/companies/${other.company.id}/document-chases/send/${randomUUID()}`,
      { channel: "whatsapp" }
    );
    expect(missing.status).toBe(404);
    expect(await chases(requirementId)).toEqual([]);
    expect(client.company.id).toBeTruthy();
  });

  it("two concurrent sends for one overdue requirement record exactly one chase", async (ctx) => {
    // Row locks and parallel connections need real Postgres (PGlite is single-connection).
    ctx.skip(!h.concurrencySupported);
    const { staff, base, requirementId } = await setup();
    const url = `${base}/document-chases/send/${requirementId}`;
    const results = await Promise.all([
      staff.as.post(url, { channel: "whatsapp" }),
      staff.as.post(url, { channel: "whatsapp" }),
    ]);
    expect(results.map((r) => r.status).sort()).toEqual([200, 201]);
    expect(results[0].body.chase.id).toBe(results[1].body.chase.id);
    expect(await chases(requirementId)).toEqual([{ chase_level: "follow_up" }]);
  });
});
