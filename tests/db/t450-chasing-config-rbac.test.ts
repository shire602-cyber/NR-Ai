/**
 * T-450: the auto-chase config switches on hourly dunning email to customers and the templates set
 * its wording, so every mutation needs settings.company, which employee lacks. The per-invoice
 * do-not-chase toggle stays at documents.write. Another tenant's company id is a 404.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const cfg = (t: Tenant) => `/api/chasing/config/${t.company.id}`;
const tpl = (t: Tenant) => `/api/chasing/templates/${t.company.id}`;

async function configRow(t: Tenant) {
  return h.sql<{ auto_chase_enabled: boolean }>(
    `SELECT auto_chase_enabled FROM chase_configs WHERE company_id = $1`,
    [t.company.id]
  );
}

async function templateRows(t: Tenant) {
  return h.sql<{ id: string; body: string }>(
    `SELECT id, body FROM chase_templates WHERE company_id = $1 ORDER BY id`,
    [t.company.id]
  );
}

const tplBody = (body = "Please pay") => ({ level: 1, language: "en", subject: "Reminder", body });

describe("[T-450] chasing config and templates need settings.company", () => {
  for (const role of ["employee", "viewer"] as const) {
    it(`${role} gets 403 on config and template mutations and nothing changes`, async () => {
      const t = await h.createTenant({ name: `T450-${role}`, role });
      const own = await h.sql<{ id: string }>(
        `INSERT INTO chase_templates (company_id, level, language, subject, body, is_default)
         VALUES ($1, 1, 'en', 's', 'existing', false) RETURNING id`,
        [t.company.id]
      );
      const id = own[0].id;
      const beforeTpl = await templateRows(t);
      const beforeCfg = await configRow(t);

      const patch = await t.as.patch(cfg(t), { autoChaseEnabled: true });
      expect(patch.status, patch.text).toBe(403);
      const create = await t.as.post(tpl(t), tplBody());
      expect(create.status, create.text).toBe(403);
      const edit = await t.as.patch(`${tpl(t)}/${id}`, { body: "hijacked" });
      expect(edit.status, edit.text).toBe(403);
      const del = await t.as.delete(`${tpl(t)}/${id}`);
      expect(del.status, del.text).toBe(403);

      expect(await templateRows(t)).toEqual(beforeTpl);
      expect(await configRow(t)).toEqual(beforeCfg);
    });
  }

  it("the owner can update config and create, edit and delete a template", async () => {
    const t = await h.createTenant({ name: "T450-owner", role: "owner" });
    const patch = await t.as.patch(cfg(t), { autoChaseEnabled: true });
    expect(patch.status, patch.text).toBe(200);
    expect((await configRow(t))[0].auto_chase_enabled).toBe(true);

    const create = await t.as.post(tpl(t), tplBody());
    expect(create.status, create.text).toBe(200);
    const id = create.body.id as string;
    const edit = await t.as.patch(`${tpl(t)}/${id}`, { body: "Updated wording" });
    expect(edit.status, edit.text).toBe(200);
    const del = await t.as.delete(`${tpl(t)}/${id}`);
    expect(del.status, del.text).toBe(200);
    expect(await templateRows(t)).toEqual([]);
  });

  it("config rejects unknown fields with 400", async () => {
    const t = await h.createTenant({ name: "T450-strict", role: "owner" });
    const res = await t.as.patch(cfg(t), { autoChaseEnabled: true, bogus: 1 });
    expect(res.status, res.text).toBe(400);
  });

  it("an employee can still read config and templates and set do-not-chase", async () => {
    const t = await h.createTenant({ name: "T450-read", role: "employee" });
    expect((await t.as.get(cfg(t))).status).toBe(200);
    expect((await t.as.get(tpl(t))).status).toBe(200);
    const inv = await h.sql<{ id: string }>(
      `INSERT INTO invoices (company_id, number, customer_name, date, total)
       VALUES ($1, 'T450-1', 'Customer', now(), 120) RETURNING id`,
      [t.company.id]
    );
    const res = await t.as.patch(`/api/chasing/invoice/${inv[0].id}/do-not-chase`, {
      doNotChase: true,
    });
    expect(res.status, res.text).toBe(200);
    expect(res.body.doNotChase).toBe(true);
  });

  it("another tenant's company id is a 404 and stays unchanged", async () => {
    const a = await h.createTenant({ name: "T450-A", role: "owner" });
    const b = await h.createTenant({ name: "T450-B" });
    const beforeCfg = await configRow(b);
    const patch = await a.as.patch(cfg(b), { autoChaseEnabled: true });
    expect(patch.status, patch.text).toBe(404);
    const create = await a.as.post(tpl(b), tplBody());
    expect(create.status, create.text).toBe(404);
    expect(await configRow(b)).toEqual(beforeCfg);
    expect(await templateRows(b)).toEqual([]);
  });
});
