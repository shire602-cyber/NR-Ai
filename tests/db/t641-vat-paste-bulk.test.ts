/**
 * T-641: the firm VAT workspace paste import posts every row to one transactional bulk route, so
 * the whole paste saves or nothing does and a retry cannot duplicate rows.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();
const BASE = "/api/firm/vat-workpapers";

let seq = 0;

async function setup() {
  const owner: Tenant = await h.createTenant({ name: "T641Owner", firmRole: "firm_owner" });
  seq += 1;
  const client = await owner.as.post("/api/firm/clients", { name: `T641 Client ${seq} LLC` });
  expect(client.status, client.text).toBe(201);
  const wp = await owner.as.post(BASE, {
    companyId: client.body.id,
    periodStart: "2026-07-01",
    periodEnd: "2026-09-30",
  });
  expect(wp.status, wp.text).toBe(201);
  return { owner, id: wp.body.id as string };
}

async function rows(workpaperId: string) {
  return h.sql<{ status: string }>(
    `SELECT status FROM vat_workpaper_rows WHERE workpaper_id = $1`,
    [workpaperId]
  );
}

const good = (n: number) => ({
  rowCategory: "standard_expense",
  invoiceNumber: `BILL-${n}`,
  documentDate: "2026-08-01",
  taxableAmount: 1000,
  vatAmount: 50,
});

describe("T-641 firm VAT workpaper bulk rows", () => {
  it("creates every row as a draft", async () => {
    const { owner, id } = await setup();
    const res = await owner.as.post(`${BASE}/${id}/rows/bulk`, {
      rows: [good(1), good(2), good(3)],
    });
    expect(res.status, res.text).toBe(201);
    expect(res.body.created).toBe(3);
    const saved = await rows(id);
    expect(saved).toHaveLength(3);
    expect(saved.every((r) => r.status === "draft")).toBe(true);
  });

  it("saves nothing when row 3 fails validation", async () => {
    const { owner, id } = await setup();
    const res = await owner.as.post(`${BASE}/${id}/rows/bulk`, {
      rows: [good(1), good(2), { ...good(3), documentDate: "2027-01-15" }],
    });
    expect(res.status, res.text).toBe(422);
    expect(res.body.code).toBe("ROW_OUTSIDE_PERIOD");
    expect(await rows(id)).toHaveLength(0);
  });

  it("returns 404 for a workpaper outside the firm's clients and saves nothing", async () => {
    const { owner, id } = await setup();
    const stranger: Tenant = await h.createTenant({ name: "T641Stranger" });
    // Move it to a plain SaaS tenant the firm does not serve.
    await h.sql(`UPDATE vat_workpapers SET company_id = $2 WHERE id = $1`, [
      id,
      stranger.company.id,
    ]);
    const res = await owner.as.post(`${BASE}/${id}/rows/bulk`, { rows: [good(1)] });
    expect(res.status, res.text).toBe(404);
    expect(await rows(id)).toHaveLength(0);
  });
});
