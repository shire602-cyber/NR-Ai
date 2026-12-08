/**
 * T-665: the firm command center counts missing documents from document_requirements (open =
 * not received, not waived, no received_at), grouped per client; no requirements gives 0.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function firmClient(owner: Awaited<ReturnType<typeof h.createTenant>>, name: string) {
  const r = await owner.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function addReq(companyId: string, status: string, receivedAt: string | null = null) {
  await h.sql(
    `INSERT INTO document_requirements (company_id, document_type, due_date, status, received_at)
     VALUES ($1, 'bank_statement', now(), $2, $3)`,
    [companyId, status, receivedAt]
  );
}

describe("T-665 buildClientSnapshots missingDocuments", () => {
  it("counts open requirements per client, 0 without requirements, onboarding is irrelevant", async () => {
    const owner = await h.createTenant({ name: "T665 Firm", firmRole: "firm_owner" });
    const none = await firmClient(owner, "T665 None");
    const some = await firmClient(owner, "T665 Some");
    await h.sql(`UPDATE companies SET onboarding_completed = false WHERE id = ANY($1::uuid[])`, [
      [none, some],
    ]);
    await addReq(some, "pending");
    await addReq(some, "requested");
    await addReq(some, "overdue");
    await addReq(some, "received");
    await addReq(some, "waived");
    await addReq(some, "pending", new Date().toISOString());

    const { buildClientSnapshots } =
      await import("../../server/services/firm-command-center.service");
    const snaps = new Map((await buildClientSnapshots([none, some])).map((s) => [s.companyId, s]));
    expect(snaps.get(none)!.missingDocuments).toBe(0);
    expect(snaps.get(some)!.missingDocuments).toBe(3);
  });
});
