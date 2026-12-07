/**
 * T-659: GET /api/admin/clients/health-overview derives lastActivity from one grouped SQL
 * (MAX(invoices.created_at) per company) instead of loading every invoice. Values must equal the
 * latest invoice or compliance-task created_at; a company with neither gives null.
 */
import { describe, expect, it } from "vitest";
import { useHarness } from "./harness";

const h = useHarness();

async function addInvoice(companyId: string, number: string, createdAt: string) {
  await h.sql(
    `INSERT INTO invoices (company_id, number, customer_name, date, created_at)
     VALUES ($1, $2, 'Seed', now(), $3::timestamp)`,
    [companyId, number, createdAt]
  );
}

describe("T-659 admin health overview lastActivity", () => {
  it("equals the latest invoice/task created_at per company, null when none", async () => {
    const admin = await h.createTenant({ name: "T659Admin", isAdmin: true, emailVerified: true });
    const a = await h.createTenant({ name: "T659A" });
    const b = await h.createTenant({ name: "T659B" });
    const c = await h.createTenant({ name: "T659C" });
    const d = await h.createTenant({ name: "T659D" });

    await addInvoice(a.company.id, "A-1", "2026-01-10T08:00:00");
    await addInvoice(a.company.id, "A-2", "2026-03-05T09:30:00");
    await addInvoice(a.company.id, "A-3", "2026-02-01T00:00:00");
    await addInvoice(b.company.id, "B-1", "2026-02-20T12:00:00");
    // D: old invoice, newer task, so the task date wins.
    await addInvoice(d.company.id, "D-1", "2026-01-01T00:00:00");
    await h.sql(
      `INSERT INTO compliance_tasks (company_id, title, category, status, due_date, created_at)
       VALUES ($1, 'T', 'other', 'pending', now() + interval '30 days', $2::timestamp)`,
      [d.company.id, "2026-04-15T10:00:00"]
    );

    const res = await admin.as.get("/api/admin/clients/health-overview");
    expect(res.status, res.text).toBe(200);
    const rows = (Array.isArray(res.body) ? res.body : res.body.clients) as any[];
    const byId = new Map(rows.map((r) => [r.companyId, r]));

    const stored = async (companyId: string, table: string) =>
      (
        await h.sql(`SELECT max(created_at) AS m FROM ${table} WHERE company_id = $1`, [companyId])
      )[0].m;

    const aLatest = new Date(await stored(a.company.id, "invoices")).toISOString();
    expect(byId.get(a.company.id)?.lastActivity).toBe(aLatest);
    const bLatest = new Date(await stored(b.company.id, "invoices")).toISOString();
    expect(byId.get(b.company.id)?.lastActivity).toBe(bLatest);
    expect(new Date(aLatest).getTime()).toBeGreaterThan(new Date(bLatest).getTime());
    expect(byId.get(c.company.id)?.lastActivity ?? null).toBeNull();
    const dLatest = new Date(await stored(d.company.id, "compliance_tasks")).toISOString();
    expect(byId.get(d.company.id)?.lastActivity).toBe(dLatest);
  });
});
