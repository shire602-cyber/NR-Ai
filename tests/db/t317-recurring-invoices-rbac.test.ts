/**
 * T-317: recurring invoice templates default to autoIssue and the scheduler issues them as the
 * company owner (posting revenue and VAT, optionally emailing the customer). Every template
 * mutation therefore needs ledger.post, which employee lacks. Reads stay open; another tenant's
 * template is a 404.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const base = (t: Tenant) => `/api/companies/${t.company.id}/recurring-invoices`;

const body = (name = "T317 Customer") => ({
  customerName: name,
  frequency: "monthly",
  startDate: "2031-01-15",
  lines: [{ description: "Retainer", quantity: 1, unitPrice: 100, vatRate: 0.05 }],
});

async function rows(t: Tenant) {
  return h.sql<{ id: string; customer_name: string; is_active: boolean }>(
    `SELECT id, customer_name, is_active FROM recurring_invoices WHERE company_id = $1 ORDER BY id`,
    [t.company.id]
  );
}

async function seed(t: Tenant, name = "seeded"): Promise<string> {
  const res = await t.as.post(base(t), body(name));
  expect(res.status, res.text).toBe(200);
  return res.body.id as string;
}

describe("[T-317] recurring invoice templates need ledger.post", () => {
  for (const role of ["employee", "viewer"] as const) {
    it(`${role} gets 403 on create, update, toggle and delete and nothing changes`, async () => {
      const t = await h.createTenant({ name: `T317-${role}`, role });
      const own = await h.sql<{ id: string }>(
        `INSERT INTO recurring_invoices (company_id, customer_name, currency, frequency, start_date, next_run_date, lines_json, auto_issue, is_active)
         VALUES ($1, 'existing', 'AED', 'monthly', '2031-01-15', '2031-01-15', '[]', true, true) RETURNING id`,
        [t.company.id]
      );
      const tid = own[0].id;
      const before = await rows(t);

      const create = await t.as.post(base(t), body());
      expect(create.status, create.text).toBe(403);
      const edit = await t.as.patch(`/api/recurring-invoices/${tid}`, { customerName: "hijacked" });
      expect(edit.status, edit.text).toBe(403);
      const toggle = await t.as.patch(`/api/recurring-invoices/${tid}/toggle`, {});
      expect(toggle.status, toggle.text).toBe(403);
      const del = await t.as.delete(`/api/recurring-invoices/${tid}`);
      expect(del.status, del.text).toBe(403);

      expect(await rows(t)).toEqual(before);
    });
  }

  it("an employee can still read the templates", async () => {
    const t = await h.createTenant({ name: "T317-read", role: "employee" });
    const list = await t.as.get(base(t));
    expect(list.status, list.text).toBe(200);
    const own = await h.sql<{ id: string }>(
      `INSERT INTO recurring_invoices (company_id, customer_name, currency, frequency, start_date, next_run_date, lines_json, auto_issue, is_active)
       VALUES ($1, 'readable', 'AED', 'monthly', '2031-01-15', '2031-01-15', '[]', true, true) RETURNING id`,
      [t.company.id]
    );
    const one = await t.as.get(`/api/recurring-invoices/${own[0].id}`);
    expect(one.status, one.text).toBe(200);
  });

  for (const role of ["bookkeeper", "accountant", "owner"] as const) {
    it(`${role} can create, update, toggle and delete`, async () => {
      const t = await h.createTenant({ name: `T317-ok-${role}`, role });
      const id = await seed(t, "by " + role);
      const edit = await t.as.patch(`/api/recurring-invoices/${id}`, { customerName: "renamed" });
      expect(edit.status, edit.text).toBe(200);
      const toggle = await t.as.patch(`/api/recurring-invoices/${id}/toggle`, {});
      expect(toggle.status, toggle.text).toBe(200);
      expect(toggle.body.isActive).toBe(false);
      const del = await t.as.delete(`/api/recurring-invoices/${id}`);
      expect(del.status, del.text).toBe(200);
      expect(await rows(t)).toEqual([]);
    });
  }

  it("another tenant's template id is a 404 and stays unchanged", async () => {
    const a = await h.createTenant({ name: "T317-A", role: "bookkeeper" });
    const b = await h.createTenant({ name: "T317-B" });
    const id = await seed(b, "tenant B");
    const before = await rows(b);

    const edit = await a.as.patch(`/api/recurring-invoices/${id}`, { customerName: "stolen" });
    expect(edit.status, edit.text).toBe(404);
    const toggle = await a.as.patch(`/api/recurring-invoices/${id}/toggle`, {});
    expect(toggle.status, toggle.text).toBe(404);
    const del = await a.as.delete(`/api/recurring-invoices/${id}`);
    expect(del.status, del.text).toBe(404);
    expect(await rows(b)).toEqual(before);
  });
});
