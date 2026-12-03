import { expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();
const endpoint = "/api/firm/bulk/invoices";
const payload = (companyIds: string[]) => ({
  companyIds,
  serviceDescription: "Advisory",
  amount: 10.01,
});

async function createClient(firm: Awaited<ReturnType<typeof h.createTenant>>, name: string) {
  const result = await firm.as.post("/api/firm/clients", {
    name,
    trnVatNumber: "100000000000003",
    emirate: "dubai",
  });
  expect(result.status, result.text).toBe(201);
  return result.body.id as string;
}

async function invoiceCount(companyId: string) {
  const [row] = await h.sql<{ n: number }>(
    `SELECT count(*)::int AS n FROM invoices WHERE company_id = $1`,
    [companyId]
  );
  return row.n;
}

it("T-334: the same Idempotency-Key replays each client's draft instead of creating another", async () => {
  const firm = await h.createTenant({ name: "Bulk idem", firmRole: "firm_owner" });
  const a = await createClient(firm, "Idem client A");
  const b = await createClient(firm, "Idem client B");
  const headers = { "Idempotency-Key": "bulk-retry-key-0001" };

  const first = await firm.as.post(endpoint, payload([a, b]), { headers });
  expect(first.status, first.text).toBe(200);
  expect(first.body.results).toHaveLength(2);
  for (const row of first.body.results) {
    expect(row).toMatchObject({ success: true, replayed: false });
  }

  const second = await firm.as.post(endpoint, payload([a, b]), { headers });
  expect(second.status, second.text).toBe(200);
  for (const row of second.body.results) {
    expect(row).toMatchObject({ success: true, replayed: true });
    const original = first.body.results.find((r: any) => r.companyId === row.companyId);
    expect(row.invoiceId).toBe(original.invoiceId);
  }

  // One draft (one monthly slot) per client, not two.
  expect(await invoiceCount(a)).toBe(1);
  expect(await invoiceCount(b)).toBe(1);
});

it("T-334: without the header every call still creates new drafts", async () => {
  const firm = await h.createTenant({ name: "Bulk no idem", firmRole: "firm_owner" });
  const a = await createClient(firm, "Plain client A");
  const b = await createClient(firm, "Plain client B");

  for (let i = 0; i < 2; i++) {
    const res = await firm.as.post(endpoint, payload([a, b]));
    expect(res.status, res.text).toBe(200);
    for (const row of res.body.results) expect(row.success).toBe(true);
  }
  expect(await invoiceCount(a)).toBe(2);
  expect(await invoiceCount(b)).toBe(2);
});
