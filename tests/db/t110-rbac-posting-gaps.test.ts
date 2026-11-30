/**
 * T-110: routes that post to (or reverse from) the GL, or that arm the receipt autopilot, must
 * demand the right permission. Before the fix, journal-templates was missing from RESOURCES (the
 * policy skipped it and the handler only checked membership), the autopilot routes checked only
 * company access, and the corporate-tax transition checked tax.submit/ledger.post only for some
 * targets. Weak roles must get 403 PERMISSION_DENIED with nothing changed; a foreign or missing
 * template id is the same 404; owner/accountant (and bookkeeper where it holds ledger.post) work.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, postJournalEntry, useHarness, type Tenant } from "./harness";

const h = useHarness();

async function addMember(t: Tenant, role: string, name: string): Promise<Tenant> {
  const m = await h.createSecondTenant({ name });
  await h.sql(`INSERT INTO company_users (company_id, user_id, role) VALUES ($1, $2, $3)`, [
    t.company.id,
    m.user.id,
    role,
  ]);
  return m;
}

function expectDenied(r: { status: number; body: any; text: string }) {
  expect(r.status, r.text).toBe(403);
  expect(r.body.code).toBe("PERMISSION_DENIED");
}

async function entryCount(t: Tenant, source: string): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1 AND source = $2`,
    [t.company.id, source]
  );
  return Number(rows[0].n);
}

const today = () => new Date().toISOString().slice(0, 10);

describe("T-110(a) journal templates require ledger.post", () => {
  async function newTemplate(t: Tenant, name: string) {
    const a = await accountByCode(t, "1020");
    const b = await accountByCode(t, "3010");
    const r = await t.as.post(`/api/companies/${t.company.id}/journal-templates`, {
      name,
      frequency: "monthly",
      nextRunOn: today(),
      lines: [
        { accountId: a.id, debit: "300.00" },
        { accountId: b.id, credit: "300.00" },
      ],
    });
    expect(r.status, r.text).toBe(201);
    return r.body as { id: string; name: string };
  }

  it("[T-110a] viewer, approver and employee cannot create, run, edit or delete templates", async () => {
    const t = await h.createTenant({ name: "TplRbac" });
    const tpl = await newTemplate(t, "Owner template");
    const a = await accountByCode(t, "1020");
    const b = await accountByCode(t, "3010");
    for (const role of ["viewer", "approver", "employee"]) {
      const m = await addMember(t, role, `Tpl${role}`);
      const create = await m.as.post(`/api/companies/${t.company.id}/journal-templates`, {
        name: `By ${role}`,
        frequency: "monthly",
        nextRunOn: today(),
        postAs: "posted",
        lines: [
          { accountId: a.id, debit: "10.00" },
          { accountId: b.id, credit: "10.00" },
        ],
      });
      expectDenied(create);
      expectDenied(await m.as.post(`/api/journal-templates/${tpl.id}/run`, {}));
      expectDenied(await m.as.patch(`/api/journal-templates/${tpl.id}`, { name: "hijacked" }));
      expectDenied(await m.as.delete(`/api/journal-templates/${tpl.id}`));
    }
    expect(await entryCount(t, "journal_template")).toBe(0);
    const rows = await h.sql<{ name: string }>(
      `SELECT name FROM journal_templates WHERE company_id = $1`,
      [t.company.id]
    );
    expect(rows).toEqual([{ name: "Owner template" }]);
  });

  it("[T-110a] owner, accountant and bookkeeper still create, run, edit and delete", async () => {
    const t = await h.createTenant({ name: "TplOk" });
    const accountant = await addMember(t, "accountant", "TplAcct");
    const bookkeeper = await addMember(t, "bookkeeper", "TplBook");
    const tpl = await newTemplate(t, "Rent");
    const run = await accountant.as.post(`/api/journal-templates/${tpl.id}/run`, {});
    expect(run.status, run.text).toBe(200);
    expect(await entryCount(t, "journal_template")).toBe(1);
    const a = await accountByCode(t, "1020");
    const b = await accountByCode(t, "3010");
    const created = await bookkeeper.as.post(`/api/companies/${t.company.id}/journal-templates`, {
      name: "Bookkeeper template",
      frequency: "monthly",
      nextRunOn: today(),
      lines: [
        { accountId: a.id, debit: "20.00" },
        { accountId: b.id, credit: "20.00" },
      ],
    });
    expect(created.status, created.text).toBe(201);
    const edited = await bookkeeper.as.patch(`/api/journal-templates/${created.body.id}`, {
      name: "Renamed",
    });
    expect(edited.status, edited.text).toBe(200);
    const bkRun = await bookkeeper.as.post(`/api/journal-templates/${created.body.id}/run`, {});
    expect(bkRun.status, bkRun.text).toBe(200);
    const del = await t.as.delete(`/api/journal-templates/${created.body.id}`);
    expect(del.status, del.text).toBe(200);
  });

  it("[T-110a] a non-member gets the same 404 for a foreign and a missing template", async () => {
    const t = await h.createTenant({ name: "TplOwnerB" });
    const tpl = await newTemplate(t, "Private");
    const outsider = await h.createSecondTenant({ name: "TplOutsider" });
    const foreign = await outsider.as.post(`/api/journal-templates/${tpl.id}/run`, {});
    const missing = await outsider.as.post(
      `/api/journal-templates/00000000-0000-4000-8000-000000000000/run`,
      {}
    );
    expect(foreign.status, foreign.text).toBe(404);
    expect(missing.status, missing.text).toBe(404);
    const { requestId: _a, ...foreignBody } = foreign.body;
    const { requestId: _b, ...missingBody } = missing.body;
    expect(foreignBody).toEqual(missingBody);
    expect(await entryCount(t, "journal_template")).toBe(0);
  });
});

describe("T-110(b) receipt autopilot routes", () => {
  const ocr = { merchant: "Cafe Test", total: 52.5, amount: 50, vatAmount: 2.5, date: today() };

  async function receiptCount(t: Tenant): Promise<number> {
    const rows = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM receipts WHERE company_id = $1`,
      [t.company.id]
    );
    return Number(rows[0].n);
  }

  it("[T-110b] viewer, approver and employee cannot run the autopilot", async () => {
    const t = await h.createTenant({ name: "ApRbac" });
    for (const role of ["viewer", "approver", "employee"]) {
      const m = await addMember(t, role, `Ap${role}`);
      expectDenied(await m.as.post("/api/ai/autopilot/process", { companyId: t.company.id, ocr }));
    }
    expect(await receiptCount(t)).toBe(0);
  });

  it("[T-110b] owner, accountant and bookkeeper can still run the autopilot", async () => {
    const t = await h.createTenant({ name: "ApOk" });
    const accountant = await addMember(t, "accountant", "ApAcct");
    const bookkeeper = await addMember(t, "bookkeeper", "ApBook");
    for (const who of [t, accountant, bookkeeper]) {
      const r = await who.as.post("/api/ai/autopilot/process", { companyId: t.company.id, ocr });
      expect(r.status, r.text).toBe(200);
    }
    expect(await receiptCount(t)).toBe(3);
  });

  it("[T-110b] only settings.company roles change the classifier config", async () => {
    const t = await h.createTenant({ name: "ClsCfg" });
    const before = await h.sql(`SELECT classifier_config FROM companies WHERE id = $1`, [
      t.company.id,
    ]);
    for (const role of ["viewer", "approver", "employee", "bookkeeper", "accountant"]) {
      const m = await addMember(t, role, `Cfg${role}`);
      expectDenied(
        await m.as.patch("/api/ai/classifier-config", {
          companyId: t.company.id,
          autopilotEnabled: true,
          autopostThreshold: 0.8,
        })
      );
    }
    expect(
      await h.sql(`SELECT classifier_config FROM companies WHERE id = $1`, [t.company.id])
    ).toEqual(before);
    const ok = await t.as.patch("/api/ai/classifier-config", {
      companyId: t.company.id,
      autopilotEnabled: true,
    });
    expect(ok.status, ok.text).toBe(200);
    expect(ok.body.autopilotEnabled).toBe(true);
  });
});

describe("T-110(c) corporate tax void and un-review", () => {
  async function tenantWithAccrual(name: string) {
    const t = await h.createTenant({ name });
    await postJournalEntry(t, {
      date: "2025-06-15",
      description: "Services",
      lines: [
        { code: "1040", debit: 1_000_000 },
        { code: "4020", credit: 1_000_000 },
      ],
    });
    const created = await t.as.post(`/api/companies/${t.company.id}/corporate-tax/returns`, {
      taxPeriodStart: "2025-01-01",
      taxPeriodEnd: "2025-12-31",
    });
    expect(created.status, created.text).toBe(201);
    const id = created.body.id as string;
    const computed = await t.as.post(`/api/corporate-tax/returns/${id}/transition`, {
      to: "computed",
    });
    expect(computed.status, computed.text).toBe(200);
    const accrued = await t.as.post(`/api/corporate-tax/returns/${id}/accrue`, {});
    expect(accrued.status, accrued.text).toBe(200);
    return { t, id };
  }

  async function status(id: string) {
    const rows = await h.sql<{ status: string; accrual_entry_id: string | null }>(
      `SELECT status, accrual_entry_id FROM corporate_tax_returns WHERE id = $1`,
      [id]
    );
    return rows[0];
  }

  it("[T-110c] viewer and employee cannot void a return that carries an accrual", async () => {
    const { t, id } = await tenantWithAccrual("CtVoidRbac");
    const before = await status(id);
    expect(before.accrual_entry_id).toBeTruthy();
    const reversals = async () =>
      Number(
        (
          await h.sql<{ n: string }>(
            `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1 AND reversed_entry_id IS NOT NULL`,
            [t.company.id]
          )
        )[0].n
      );
    const base = await reversals();
    for (const role of ["viewer", "employee"]) {
      const m = await addMember(t, role, `CtVoid${role}`);
      expectDenied(await m.as.post(`/api/corporate-tax/returns/${id}/transition`, { to: "void" }));
    }
    expect(await status(id)).toEqual(before);
    expect(await reversals()).toBe(base);
    const accountant = await addMember(t, "accountant", "CtVoidAcct");
    const ok = await accountant.as.post(`/api/corporate-tax/returns/${id}/transition`, {
      to: "void",
    });
    expect(ok.status, ok.text).toBe(200);
    expect((await status(id)).status).toBe("void");
    expect(await reversals()).toBe(base + 1);
  });

  it("[T-110c] un-review (reviewed to computed) needs tax.submit", async () => {
    const { t, id } = await tenantWithAccrual("CtUnreview");
    const reviewer = await addMember(t, "accountant", "CtRev");
    const rev = await reviewer.as.post(`/api/corporate-tax/returns/${id}/transition`, {
      to: "reviewed",
    });
    expect(rev.status, rev.text).toBe(200);
    for (const role of ["employee", "bookkeeper"]) {
      const m = await addMember(t, role, `CtUn${role}`);
      expectDenied(
        await m.as.post(`/api/corporate-tax/returns/${id}/transition`, { to: "computed" })
      );
    }
    expect((await status(id)).status).toBe("reviewed");
    const back = await reviewer.as.post(`/api/corporate-tax/returns/${id}/transition`, {
      to: "computed",
    });
    expect(back.status, back.text).toBe(200);
    expect((await status(id)).status).toBe("computed");
  });
});
