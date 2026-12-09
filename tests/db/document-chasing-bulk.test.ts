/**
 * T-509: bulk document chase must not record chases that were never sent.
 *
 * POST .../document-chases/bulk-send only prepares wa.me links. It writes no document_chases row and
 * changes no requirement status; the chase is recorded when the firm opens one link through the
 * single-send route. Chase writes validate with strictBody (unknown field / invalid enum = 400).
 */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function linkToNrFirm(companyId: string) {
  const { NR_FIRM_ID } = await import("../../server/services/firm/scope");
  await h.sql(
    `INSERT INTO firm_client_links (company_id, firm_id, status) VALUES ($1, $2, 'active')`,
    [companyId, NR_FIRM_ID]
  );
}

function daysAgo(n: number): string {
  return new Date(Date.now() - n * 86_400_000).toISOString().slice(0, 10);
}

async function setup() {
  const staff = await h.createTenant({ firmRole: "firm_owner" });
  const client = await h.createSecondTenant({ companyColumns: { company_type: "customer" } });
  await linkToNrFirm(client.company.id);
  await h.sql(`UPDATE companies SET contact_phone = $1 WHERE id = $2`, [
    "+971501234567",
    client.company.id,
  ]);
  const base = `/api/companies/${client.company.id}`;
  const reqs: string[] = [];
  for (const documentType of ["bank_statement", "trade_license"]) {
    const r = await staff.as.post(`${base}/document-requirements`, {
      documentType,
      dueDate: daysAgo(5),
    });
    expect(r.status, r.text).toBe(201);
    reqs.push(r.body.id);
  }
  return { staff, client, base, reqs };
}

const chaseCount = async (companyId: string) =>
  Number(
    (
      await h.sql(`SELECT count(*)::int AS n FROM document_chases WHERE company_id = $1`, [
        companyId,
      ])
    )[0].n
  );

describe("T-509: bulk chase prepares links and records nothing", () => {
  it("bulk-send lists the prepared links without writing chases or changing statuses", async () => {
    const { staff, client, base, reqs } = await setup();

    const res = await staff.as.post(`${base}/document-chases/bulk-send`, {});
    expect(res.status, res.text).toBe(200);
    expect(res.body.preparedCount).toBe(2);
    expect(res.body.prepared).toHaveLength(2);
    expect(res.body.prepared.map((p: any) => p.requirementId).sort()).toEqual([...reqs].sort());
    for (const p of res.body.prepared) {
      expect(p.whatsappLink).toMatch(/^https:\/\/wa\.me\//);
      expect(p.message).toBeTruthy();
      expect(p.companyName).toBe(client.company.name);
    }

    expect(await chaseCount(client.company.id)).toBe(0);
    const statuses = await h.sql(`SELECT status FROM document_requirements WHERE company_id = $1`, [
      client.company.id,
    ]);
    expect(statuses.map((r: any) => r.status)).toEqual(["pending", "pending"]);

    // The queue is unchanged: calling bulk-send again prepares the same two.
    const again = await staff.as.post(`${base}/document-chases/bulk-send`, {});
    expect(again.body.preparedCount).toBe(2);

    // Opening one link goes through the single-send path and records exactly one chase.
    const target = res.body.prepared[0];
    const one = await staff.as.post(`${base}/document-chases/send/${target.requirementId}`, {
      overrideMessage: target.message,
    });
    expect(one.status, one.text).toBe(201);
    expect(await chaseCount(client.company.id)).toBe(1);
    const sent = await h.sql(`SELECT status FROM document_requirements WHERE id = $1`, [
      target.requirementId,
    ]);
    expect(sent[0].status).toBe("requested");
  });

  it("rejects unknown fields and invalid enums on every chase write route", async () => {
    const { staff, base, reqs } = await setup();
    const cases: Array<{ label: string; method: "post" | "patch"; path: string; body: unknown }> = [
      {
        label: "create unknown",
        method: "post",
        path: `${base}/document-requirements`,
        body: { documentType: "bank_statement", dueDate: daysAgo(1), bogus: 1 },
      },
      {
        label: "create enum",
        method: "post",
        path: `${base}/document-requirements`,
        body: { documentType: "not_a_type", dueDate: daysAgo(1) },
      },
      {
        label: "update unknown",
        method: "patch",
        path: `${base}/document-requirements/${reqs[0]}`,
        body: { bogus: 1 },
      },
      {
        label: "update enum",
        method: "patch",
        path: `${base}/document-requirements/${reqs[0]}`,
        body: { status: "not_a_status" },
      },
      {
        label: "send unknown",
        method: "post",
        path: `${base}/document-chases/send/${reqs[0]}`,
        body: { bogus: 1 },
      },
      {
        label: "send enum",
        method: "post",
        path: `${base}/document-chases/send/${reqs[0]}`,
        body: { channel: "carrier_pigeon" },
      },
      {
        label: "bulk unknown",
        method: "post",
        path: `${base}/document-chases/bulk-send`,
        body: { bogus: 1 },
      },
    ];
    for (const c of cases) {
      const res = await staff.as[c.method](c.path, c.body);
      expect(res.status, `${c.label}: ${res.text}`).toBe(400);
    }
  });

  it("a foreign company still gets 404 on bulk-send and send", async () => {
    const { client } = await setup();
    const stranger = await h.createSecondTenant({ firmRole: "firm_admin" });
    const bulk = await stranger.as.post(
      `/api/companies/${client.company.id}/document-chases/bulk-send`,
      {}
    );
    expect(bulk.status, bulk.text).toBe(404);
    const send = await stranger.as.post(
      `/api/companies/${client.company.id}/document-chases/send/${randomUUID()}`,
      {}
    );
    expect(send.status, send.text).toBe(404);
  });
});
