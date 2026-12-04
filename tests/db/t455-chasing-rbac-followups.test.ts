/**
 * T-455: chasing follow-ups to T-450.
 *  - template create/edit and the do-not-chase toggle reject unknown fields (strictBody);
 *  - the customer send routes carry explicit documents.write rules (the same permission as the
 *    invoice send-reminder route), so a viewer or approver is refused and nothing is queued;
 *  - config writes need settings.company: admin passes, accountant does not.
 * No email provider is configured, so the outbox never receives a row in any case here.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

const cfg = (t: Tenant) => `/api/chasing/config/${t.company.id}`;
const tpl = (t: Tenant) => `/api/chasing/templates/${t.company.id}`;
const tplBody = { level: 1, language: "en", subject: "Reminder", body: "Please pay" };

async function invoiceFor(t: Tenant, number: string) {
  const rows = await h.sql<{ id: string }>(
    `INSERT INTO invoices (company_id, number, customer_name, date, total)
     VALUES ($1, $2, 'Customer', now(), 120) RETURNING id`,
    [t.company.id, number]
  );
  return rows[0].id;
}

const outboxCount = async (t: Tenant) =>
  (await h.sql(`SELECT 1 FROM email_outbox WHERE company_id = $1`, [t.company.id])).length;

describe("[T-455] chasing config role split", () => {
  it("admin may patch the config, accountant may not", async () => {
    const admin = await h.createTenant({ name: "T455-admin", role: "admin" });
    const ok = await admin.as.patch(cfg(admin), { autoChaseEnabled: true });
    expect(ok.status, ok.text).toBe(200);

    const acct = await h.createTenant({ name: "T455-acct", role: "accountant" });
    const denied = await acct.as.patch(cfg(acct), { autoChaseEnabled: true });
    expect(denied.status, denied.text).toBe(403);
    const rows = await h.sql(`SELECT 1 FROM chase_configs WHERE company_id = $1`, [
      acct.company.id,
    ]);
    expect(rows).toHaveLength(0);
  });
});

describe("[T-455] strict bodies", () => {
  it("template create and edit reject unknown fields", async () => {
    const t = await h.createTenant({ name: "T455-tpl", role: "owner" });
    const bad = await t.as.post(tpl(t), { ...tplBody, isDefault: true, extra: 1 });
    expect(bad.status, bad.text).toBe(400);
    expect(bad.body.code).toBe("VALIDATION_ERROR");
    expect(
      await h.sql(`SELECT 1 FROM chase_templates WHERE company_id = $1`, [t.company.id])
    ).toEqual([]);

    const created = await t.as.post(tpl(t), tplBody);
    expect(created.status, created.text).toBe(200);
    const badEdit = await t.as.patch(`${tpl(t)}/${created.body.id}`, {
      body: "changed",
      companyId: t.company.id,
      bogus: true,
    });
    expect(badEdit.status, badEdit.text).toBe(400);
    const rows = await h.sql<{ body: string }>(`SELECT body FROM chase_templates WHERE id = $1`, [
      created.body.id,
    ]);
    expect(rows[0].body).toBe("Please pay");

    const goodEdit = await t.as.patch(`${tpl(t)}/${created.body.id}`, { body: "Updated" });
    expect(goodEdit.status, goodEdit.text).toBe(200);
  });

  it("do-not-chase rejects unknown fields and non-boolean values", async () => {
    const t = await h.createTenant({ name: "T455-dnc", role: "employee" });
    const id = await invoiceFor(t, "T455-1");
    const path = `/api/chasing/invoice/${id}/do-not-chase`;
    const unknown = await t.as.patch(path, { doNotChase: true, bogus: 1 });
    expect(unknown.status, unknown.text).toBe(400);
    const wrongType = await t.as.patch(path, { doNotChase: "yes" });
    expect(wrongType.status, wrongType.text).toBe(400);
    const flag = await h.sql<{ do_not_chase: boolean }>(
      `SELECT do_not_chase FROM invoices WHERE id = $1`,
      [id]
    );
    expect(flag[0].do_not_chase).toBe(false);

    const ok = await t.as.patch(path, { doNotChase: true });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.doNotChase).toBe(true);
  });
});

describe("[T-455] send routes need documents.write", () => {
  for (const role of ["viewer", "approver"] as const) {
    it(`${role} is refused on bulk-send and single send; nothing is queued`, async () => {
      const t = await h.createTenant({ name: `T455-send-${role}`, role });
      const id = await invoiceFor(t, `T455-s-${role}`);
      const bulk = await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
      expect(bulk.status, bulk.text).toBe(403);
      const one = await t.as.post(`/api/chasing/send/${id}`, { method: "manual" });
      expect(one.status, one.text).toBe(403);
      expect(await outboxCount(t)).toBe(0);
    });
  }

  it("an employee (documents.write) may call bulk-send; with no overdue invoices nothing is sent", async () => {
    const t = await h.createTenant({ name: "T455-send-employee", role: "employee" });
    const res = await t.as.post(`/api/chasing/bulk-send/${t.company.id}`, { language: "en" });
    expect(res.status, res.text).toBe(200);
    expect(res.body.queued).toBe(0);
    expect(await outboxCount(t)).toBe(0);
  });

  it("another tenant's company id and invoice id are a 404", async () => {
    const a = await h.createTenant({ name: "T455-send-A", role: "owner" });
    const b = await h.createTenant({ name: "T455-send-B" });
    const invB = await invoiceFor(b, "T455-B1");
    const bulk = await a.as.post(`/api/chasing/bulk-send/${b.company.id}`, { language: "en" });
    expect(bulk.status, bulk.text).toBe(404);
    const one = await a.as.post(`/api/chasing/send/${invB}`, { method: "manual" });
    expect(one.status, one.text).toBe(404);
    expect(await outboxCount(b)).toBe(0);
  });
});
