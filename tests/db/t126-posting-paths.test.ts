/**
 * T-126: paths that post to the GL for a user must check that the user holds ledger.post.
 * (a) A receipt upload auto-posts only when the uploader holds ledger.post; an employee's
 *     receipt is saved and left for review, exactly as when the autopilot is off.
 * (b) The recurring-journal scheduler posts as the template's creator; a creator who has since
 *     been demoted (or removed) no longer posts, and the run is recorded as failed.
 */
import { describe, expect, it } from "vitest";
import { accountByCode, useHarness, type Tenant } from "./harness";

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

const today = () => new Date().toISOString().slice(0, 10);

async function entryCount(t: Tenant, source: string): Promise<number> {
  const rows = await h.sql<{ n: string }>(
    `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1 AND source = $2`,
    [t.company.id, source]
  );
  return Number(rows[0].n);
}

describe("T-126(a) receipt upload auto-post needs ledger.post", () => {
  /** Autopilot armed and a trusted merchant rule (5+ accepts) for "Cafe Rule". */
  async function armedTenant(name: string): Promise<Tenant> {
    const t = await h.createTenant({ name });
    const expense = await accountByCode(t, "5000");
    await h.sql(`UPDATE accounts SET name_en = 'Meals' WHERE id = $1`, [expense.id]);
    await h.sql(
      `INSERT INTO ai_company_rules
         (company_id, merchant_pattern, account_id, times_applied, times_accepted, confidence, is_active)
       VALUES ($1, 'cafe rule', $2, 10, 8, 0.95, true)`,
      [t.company.id, expense.id]
    );
    const arm = await t.as.patch("/api/ai/classifier-config", {
      companyId: t.company.id,
      autopilotEnabled: true,
    });
    expect(arm.status, arm.text).toBe(200);
    return t;
  }

  const upload = (who: Tenant, t: Tenant) =>
    who.as.post(`/api/companies/${t.company.id}/receipts`, {
      merchant: "Cafe Rule",
      date: today(),
      amount: 50,
      vatAmount: 0, // a VAT line would hit the 1050 control-account guard (separate finding)
      currency: "AED",
      category: "Meals",
      suggestedCategory: "Meals",
      classifierMethod: "rule",
    });

  async function receiptRows(t: Tenant) {
    return h.sql<{ id: string; posted: boolean; journal_entry_id: string | null }>(
      `SELECT id, posted, journal_entry_id FROM receipts WHERE company_id = $1`,
      [t.company.id]
    );
  }

  it("[T-126a] an employee's upload is saved and queued, with no journal entry", async () => {
    const t = await armedTenant("RcptEmp");
    const employee = await addMember(t, "employee", "RcptEmployee");
    const r = await upload(employee, t);
    expect(r.status, r.text).toBe(200);
    expect(r.body.posted).toBeFalsy();
    const rows = await receiptRows(t);
    expect(rows).toHaveLength(1);
    expect(rows[0].posted).toBe(false);
    expect(rows[0].journal_entry_id).toBeNull();
    const entries = await h.sql<{ n: string }>(
      `SELECT count(*)::text AS n FROM journal_entries WHERE company_id = $1`,
      [t.company.id]
    );
    expect(Number(entries[0].n)).toBe(0);
  });

  it("[T-126a] an accountant's upload still auto-posts", async () => {
    const t = await armedTenant("RcptAcct");
    const accountant = await addMember(t, "accountant", "RcptAccountant");
    const r = await upload(accountant, t);
    expect(r.status, r.text).toBe(200);
    const rows = await receiptRows(t);
    expect(rows).toHaveLength(1);
    expect(rows[0].posted).toBe(true);
    expect(rows[0].journal_entry_id).toBeTruthy();
  });
});

describe("T-126(b) journal-template scheduler needs the creator to hold ledger.post", () => {
  async function newTemplate(who: Tenant, t: Tenant, name: string) {
    const a = await accountByCode(t, "1020");
    const b = await accountByCode(t, "3010");
    const r = await who.as.post(`/api/companies/${t.company.id}/journal-templates`, {
      name,
      frequency: "monthly",
      nextRunOn: today(),
      lines: [
        { accountId: a.id, debit: "300.00" },
        { accountId: b.id, credit: "300.00" },
      ],
    });
    expect(r.status, r.text).toBe(201);
    return r.body as { id: string };
  }

  async function lastRun(t: Tenant) {
    const rows = await h.sql<{ last_status: string; last_error: string | null }>(
      `SELECT last_status, last_error FROM company_automation_settings
        WHERE company_id = $1 AND automation_key = 'recurringJournals'`,
      [t.company.id]
    );
    return rows[0];
  }

  it("[T-126b] a creator demoted to employee no longer posts; the failed run is recorded", async () => {
    const t = await h.createTenant({ name: "TplDemote" });
    const accountant = await addMember(t, "accountant", "TplDemoted");
    const tpl = await newTemplate(accountant, t, "Demoted creator");
    await h.sql(
      `UPDATE company_users SET role = 'employee' WHERE company_id = $1 AND user_id = $2`,
      [t.company.id, accountant.user.id]
    );
    const { runDueJournalTemplates } = await import("../../server/ledger/templates");
    await runDueJournalTemplates();
    expect(await entryCount(t, "journal_template")).toBe(0);
    const run = await lastRun(t);
    expect(run.last_status).toBe("failed");
    expect(run.last_error).toMatch(/ledger\.post/);
    const rows = await h.sql<{ is_active: boolean; next_run_on: string }>(
      `SELECT is_active, to_char(next_run_on, 'YYYY-MM-DD') AS next_run_on
         FROM journal_templates WHERE id = $1`,
      [tpl.id]
    );
    // Left as is: still active and still due, so it resumes once the creator is restored.
    expect(rows[0]).toEqual({ is_active: true, next_run_on: today() });
  });

  it("[T-126b] a creator who was removed from the company no longer posts", async () => {
    const t = await h.createTenant({ name: "TplRemoved" });
    const accountant = await addMember(t, "accountant", "TplRemovedUser");
    await newTemplate(accountant, t, "Removed creator");
    await h.sql(`DELETE FROM company_users WHERE company_id = $1 AND user_id = $2`, [
      t.company.id,
      accountant.user.id,
    ]);
    const { runDueJournalTemplates } = await import("../../server/ledger/templates");
    await runDueJournalTemplates();
    expect(await entryCount(t, "journal_template")).toBe(0);
    expect((await lastRun(t)).last_status).toBe("failed");
  });

  it("[T-126b] a template whose creator still holds ledger.post posts normally", async () => {
    const t = await h.createTenant({ name: "TplStillOk" });
    const accountant = await addMember(t, "accountant", "TplKeeper");
    await newTemplate(accountant, t, "Accountant template");
    await newTemplate(t, t, "Owner template");
    const { runDueJournalTemplates } = await import("../../server/ledger/templates");
    await runDueJournalTemplates();
    expect(await entryCount(t, "journal_template")).toBe(2);
    expect((await lastRun(t)).last_status).toBe("ok");
  });
  describe("bypass roles still need access to the company", () => {
    async function clientTenant(name: string) {
      const t = await h.createTenant({ name, companyColumns: { company_type: "client" } });
      const creator = await h.createSecondTenant({
        name: `${name}Creator`,
        firmRole: "firm_admin",
        isAdmin: false,
      });
      const tpl = await newTemplate(t, t, "Firm creator template");
      await h.sql(`UPDATE journal_templates SET created_by = $1 WHERE id = $2`, [
        creator.user.id,
        tpl.id,
      ]);
      return { t, creator };
    }

    it("[T-126b] an unassigned firm_admin creator does not post", async () => {
      const { t } = await clientTenant("TplFirmUnassigned");
      const { runDueJournalTemplates } = await import("../../server/ledger/templates");
      await runDueJournalTemplates();
      expect(await entryCount(t, "journal_template")).toBe(0);
      expect((await lastRun(t)).last_status).toBe("failed");
    });

    it("[T-126b] a non-member platform admin creator does not post", async () => {
      const t = await h.createTenant({ name: "TplPlatformAdmin" });
      const admin = await h.createSecondTenant({ name: "TplPlatAdminUser", isAdmin: true });
      const tpl = await newTemplate(t, t, "Admin creator template");
      await h.sql(`UPDATE journal_templates SET created_by = $1 WHERE id = $2`, [
        admin.user.id,
        tpl.id,
      ]);
      const { runDueJournalTemplates } = await import("../../server/ledger/templates");
      await runDueJournalTemplates();
      expect(await entryCount(t, "journal_template")).toBe(0);
      expect((await lastRun(t)).last_status).toBe("failed");
    });

    it("[T-126b] an assigned firm_admin creator (no company_users row) still posts", async () => {
      const { t, creator } = await clientTenant("TplFirmAssigned");
      await h.sql(`INSERT INTO firm_staff_assignments (user_id, company_id) VALUES ($1, $2)`, [
        creator.user.id,
        t.company.id,
      ]);
      const { runDueJournalTemplates } = await import("../../server/ledger/templates");
      await runDueJournalTemplates();
      expect(await entryCount(t, "journal_template")).toBe(1);
    });
  });
});
