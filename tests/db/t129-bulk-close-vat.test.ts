/**
 * T-129: bulk period-close VAT readiness follow-ups.
 *  - a VAT group member with no TRN still runs the group coverage check;
 *  - a group member's VAT periods follow the group representative's stagger;
 *  - no TRN / no VAT period ending in the window is "not applicable", never "prepared".
 * (An "Annually" company stays quarterly: the filing route, the VAT engine and the calendar all
 * use `frequencyOf`, so `vatPeriods` keeps that rule.)
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";

const h = useHarness();

type Row = {
  companyId: string;
  checks: { vatPrepared: boolean; vatState?: string };
  issues: string[];
  readyToClose: boolean;
};

async function firmClient(owner: Tenant, name: string) {
  const r = await owner.as.post("/api/firm/clients", { name, trnVatNumber: "100000000000003" });
  expect(r.status, r.text).toBe(201);
  return r.body.id as string;
}

async function closeRow(owner: Tenant, companyId: string, period = "2026-Q3"): Promise<Row> {
  const r = await owner.as.post("/api/firm/bulk/period-close", { companyIds: [companyId], period });
  expect(r.status, r.text).toBe(200);
  return r.body.find((x: Row) => x.companyId === companyId);
}

/** A group (representative + members) with the audit record that gives it member authority. */
async function makeGroup(owner: Tenant, rep: string, members: string[]) {
  const [group] = await h.sql<{ id: string }>(
    `INSERT INTO vat_groups (representative_company_id, name, group_trn, created_by)
     VALUES ($1, 'VAT Group', '100000000000029', $2) RETURNING id`,
    [rep, owner.user.id]
  );
  for (const m of [rep, ...members]) {
    await h.sql("INSERT INTO vat_group_members (group_id, company_id) VALUES ($1, $2)", [
      group.id,
      m,
    ]);
  }
  const ids = [...new Set([rep, ...members].map((m) => m.toLowerCase()))].sort();
  await h.sql(
    `INSERT INTO audit_logs (company_id, user_id, action, resource_type, resource_id, details)
     VALUES ($1, $2, 'vat.group.upsert', 'vat_group', $3, $4)`,
    [
      rep,
      owner.user.id,
      group.id,
      JSON.stringify({
        after: {
          name: "VAT Group",
          groupTrn: "100000000000029",
          members: ids,
          memberAuthority: "settings.company",
        },
      }),
    ]
  );
  return { groupId: group.id, memberIds: ids };
}

async function groupReturn(
  owner: Tenant,
  rep: string,
  group: { groupId: string; memberIds: string[] },
  from: string,
  to: string,
  status: string
) {
  const snapshot = {
    filingVatGroup: {
      groupId: group.groupId,
      name: "VAT Group",
      groupTrn: "100000000000029",
      memberIds: group.memberIds,
      provenance: "recorded",
      memberAuthority: "settings.company",
    },
  };
  await h.sql(
    `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by,
                              vat_group_id, reconciliation_snapshot)
     VALUES ($1, $2, $3, $3, $4, $5, $6, $7::jsonb)`,
    [rep, from, to, status, owner.user.id, group.groupId, JSON.stringify(snapshot)]
  );
}

describe("T-129 bulk close VAT readiness", () => {
  it("a no-TRN group member listed in a frozen scope with an unprepared return is blocked", async () => {
    const owner = await h.createTenant({ name: "T129 NoTrn Member Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "T129 Rep A");
    const member = await firmClient(owner, "T129 NoTrn Member");
    await h.sql(`UPDATE companies SET trn_vat_number = NULL WHERE id = $1`, [member]);
    const group = await makeGroup(owner, rep, [member]);
    await groupReturn(owner, rep, group, "2026-07-01", "2026-09-30", "draft");
    const row = await closeRow(owner, member);
    expect(row.checks.vatPrepared).toBe(false);
    expect(row.checks.vatState).toBe("not_prepared");
    expect(row.issues).toContain("VAT return not prepared");
    expect(row.readyToClose).toBe(false);
  });

  it("a no-TRN group member whose group return is submitted is prepared", async () => {
    const owner = await h.createTenant({ name: "T129 NoTrn Done Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "T129 Rep B");
    const member = await firmClient(owner, "T129 NoTrn Done Member");
    await h.sql(`UPDATE companies SET trn_vat_number = NULL WHERE id = $1`, [member]);
    const group = await makeGroup(owner, rep, [member]);
    await groupReturn(owner, rep, group, "2026-07-01", "2026-09-30", "submitted");
    const row = await closeRow(owner, member);
    expect(row.checks.vatPrepared).toBe(true);
    expect(row.checks.vatState).toBe("prepared");
  });

  it("a member's VAT periods follow the representative's stagger, not its own", async () => {
    const owner = await h.createTenant({ name: "T129 Stagger Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "T129 Rep Feb");
    const member = await firmClient(owner, "T129 Member Jan");
    await h.sql(`UPDATE companies SET vat_period_start_month = 2 WHERE id = $1`, [rep]);
    const group = await makeGroup(owner, rep, [member]);
    // The representative's own period May-Jul ends in Q3; the member's own stagger (Jan start)
    // would ask for Jul-Sep, which the group never files.
    await groupReturn(owner, rep, group, "2026-05-01", "2026-07-31", "filed");
    const row = await closeRow(owner, member);
    expect(row.checks.vatPrepared).toBe(true);
    expect(row.issues).not.toContain("VAT return not prepared");
  });

  it("a no-TRN standalone company is not applicable, not prepared", async () => {
    const owner = await h.createTenant({ name: "T129 Standalone Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "T129 No TRN Standalone");
    await h.sql(
      `UPDATE companies SET trn_vat_number = NULL, tax_registration_type = 'Non-registered' WHERE id = $1`,
      [id]
    );
    const row = await closeRow(owner, id);
    expect(row.checks.vatState).toBe("not_applicable");
    expect(row.checks.vatPrepared).toBe(false);
    expect(row.issues).not.toContain("VAT return not prepared");
  });

  it("a registered company with no VAT period ending in the window is not applicable", async () => {
    const owner = await h.createTenant({ name: "T129 Window Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "T129 Quarterly In August");
    const row = await closeRow(owner, id, "2026-08");
    expect(row.checks.vatState).toBe("not_applicable");
    expect(row.checks.vatPrepared).toBe(false);
    expect(row.readyToClose).toBe(true);
  });

  it("a no-TRN group member with no group return at all is blocked, not applicable is wrong", async () => {
    const owner = await h.createTenant({ name: "T129 NoReturn Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "T129 Rep Empty");
    const member = await firmClient(owner, "T129 NoTrn Empty Member");
    await h.sql(`UPDATE companies SET trn_vat_number = NULL WHERE id = $1`, [member]);
    await makeGroup(owner, rep, [member]);
    const row = await closeRow(owner, member);
    expect(row.checks.vatState).toBe("not_prepared");
    expect(row.readyToClose).toBe(false);
  });

  it("a no-TRN group member with only partial group coverage is blocked", async () => {
    const owner = await h.createTenant({ name: "T129 Partial Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "T129 Rep Partial");
    const member = await firmClient(owner, "T129 NoTrn Partial Member");
    await h.sql(`UPDATE companies SET trn_vat_number = NULL WHERE id = $1`, [member]);
    const group = await makeGroup(owner, rep, [member]);
    await groupReturn(owner, rep, group, "2026-07-01", "2026-08-31", "submitted");
    const row = await closeRow(owner, member);
    expect(row.checks.vatState).toBe("not_prepared");
  });

  it("a registered company with no TRN on the row and no return is not prepared", async () => {
    const owner = await h.createTenant({ name: "T129 NoTrnReg Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "T129 Registered No TRN");
    await h.sql(
      `UPDATE companies SET trn_vat_number = NULL, tax_registration_type = 'Standard' WHERE id = $1`,
      [id]
    );
    const row = await closeRow(owner, id);
    expect(row.checks.vatState).toBe("not_prepared");
    expect(row.readyToClose).toBe(false);
  });

  it("a group representative with a null company TRN is judged on its periods", async () => {
    const owner = await h.createTenant({ name: "T129 RepNull Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "T129 Rep Null TRN");
    const member = await firmClient(owner, "T129 Member Of Null Rep");
    await h.sql(`UPDATE companies SET trn_vat_number = NULL WHERE id = $1`, [rep]);
    const group = await makeGroup(owner, rep, [member]);
    expect((await closeRow(owner, rep)).checks.vatState).toBe("not_prepared");
    await groupReturn(owner, rep, group, "2026-07-01", "2026-09-30", "submitted");
    expect((await closeRow(owner, rep)).checks.vatState).toBe("prepared");
  });

  it("an unauthorised group row does not lend its stagger", async () => {
    const owner = await h.createTenant({ name: "T129 Unauth Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "T129 Rep Unauth");
    const member = await firmClient(owner, "T129 Member Unauth");
    await h.sql(`UPDATE companies SET vat_period_start_month = 2 WHERE id = $1`, [rep]);
    const [g] = await h.sql<{ id: string }>(
      `INSERT INTO vat_groups (representative_company_id, name, group_trn, created_by)
       VALUES ($1, 'VAT Group', '100000000000029', $2) RETURNING id`,
      [rep, owner.user.id]
    );
    await h.sql("INSERT INTO vat_group_members (group_id, company_id) VALUES ($1, $2), ($1, $3)", [
      g.id,
      rep,
      member,
    ]);
    // Own Jul-Sep return exists; the representative's May-Jul stagger must not apply.
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, '2026-07-01', '2026-09-30', '2026-09-30', 'filed', $2)`,
      [member, owner.user.id]
    );
    expect((await closeRow(owner, member)).checks.vatState).toBe("prepared");
  });

  it("an authorised member whose own stagger has no period in the window is not ready (period 2026-07)", async () => {
    const owner = await h.createTenant({ name: "T129 JanFeb Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "T129 Rep Feb Empty");
    const member = await firmClient(owner, "T129 Member Jan Empty");
    await h.sql(`UPDATE companies SET vat_period_start_month = 2 WHERE id = $1`, [rep]);
    await h.sql(`UPDATE companies SET vat_period_start_month = 1 WHERE id = $1`, [member]);
    await makeGroup(owner, rep, [member]);
    const row = await closeRow(owner, member, "2026-07");
    expect(row.checks.vatState).toBe("not_prepared");
    expect(row.readyToClose).toBe(false);
    expect(row.issues.filter((i) => i === "VAT return not prepared")).toHaveLength(1);
  });

  it("a representative the firm cannot see (another firm) leaves the member not prepared", async () => {
    const owner = await h.createTenant({ name: "T129 Hidden Firm", firmRole: "firm_owner" });
    const other = await h.createTenant({ name: "T129 Other Firm" });
    const rep = other.company.id;
    const member = await firmClient(owner, "T129 Member Of Foreign Rep");
    // The representative files May-Jul (Feb stagger); the member's own Jan stagger has no period
    // in 2026-07, so only the repHidden branch can make this window blocked (not not_applicable).
    await h.sql(`UPDATE companies SET vat_period_start_month = 2 WHERE id = $1`, [rep]);
    await h.sql(`UPDATE companies SET vat_period_start_month = 1 WHERE id = $1`, [member]);
    const group = await makeGroup(other, rep, [member]);
    await groupReturn(other, rep, group, "2026-05-01", "2026-07-31", "submitted");
    const row = await closeRow(owner, member, "2026-07");
    expect(row.checks.vatState).toBe("not_prepared");
    expect(row.issues).toContain("VAT period carried by a group return you cannot access");
    expect(row.readyToClose).toBe(false);
  });

  it("a former member whose period sits in a group return the firm cannot use is blocked", async () => {
    const owner = await h.createTenant({ name: "T129 Former Firm", firmRole: "firm_owner" });
    const other = await h.createTenant({ name: "T129 Former Other" });
    const rep = other.company.id;
    const x = await firmClient(owner, "T129 Former Member");
    await h.sql(
      `UPDATE companies SET trn_vat_number = NULL, tax_registration_type = 'Non-registered' WHERE id = $1`,
      [x]
    );
    const group = await makeGroup(other, rep, [x]);
    await groupReturn(other, rep, group, "2026-07-01", "2026-09-30", "submitted");
    await h.sql(`DELETE FROM vat_group_members WHERE company_id = $1`, [x]);
    const row = await closeRow(owner, x);
    expect(row.checks.vatState).toBe("not_prepared");
    expect(row.issues).toContain("VAT period carried by a group return you cannot access");
    expect(row.issues).not.toContain("VAT return not prepared");
  });

  it("a non-registered former member whose period a visible group return carries is prepared", async () => {
    const owner = await h.createTenant({ name: "T129 Former Visible", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "T129 Visible Rep");
    const x = await firmClient(owner, "T129 Former Visible Member");
    await h.sql(
      `UPDATE companies SET trn_vat_number = NULL, tax_registration_type = 'Non-registered' WHERE id = $1`,
      [x]
    );
    const group = await makeGroup(owner, rep, [x]);
    await groupReturn(owner, rep, group, "2026-07-01", "2026-09-30", "submitted");
    await h.sql(`DELETE FROM vat_group_members WHERE company_id = $1`, [x]);
    const row = await closeRow(owner, x);
    expect(row.checks.vatState).toBe("prepared");
    expect(row.readyToClose).toBe(true);
  });

  it("a non-registered standalone company with its own prepared return is not applicable", async () => {
    const owner = await h.createTenant({ name: "T129 NonReg Own Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "T129 NonReg Own Return");
    await h.sql(
      `UPDATE companies SET trn_vat_number = NULL, tax_registration_type = 'Non-registered' WHERE id = $1`,
      [id]
    );
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, '2026-07-01', '2026-09-30', '2026-09-30', 'filed', $2)`,
      [id, owner.user.id]
    );
    const row = await closeRow(owner, id);
    expect(row.checks.vatState).toBe("not_applicable");
    expect(row.checks.vatPrepared).toBe(false);
    expect(row.readyToClose).toBe(true);
  });

  it("a non-registered non-member with its own draft return in the window is blocked", async () => {
    const owner = await h.createTenant({ name: "T162 NonReg Draft Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "T162 NonReg Draft Return");
    await h.sql(`UPDATE companies SET tax_registration_type = 'Non-registered' WHERE id = $1`, [
      id,
    ]);
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, '2026-07-01', '2026-09-30', '2026-09-30', 'draft', $2)`,
      [id, owner.user.id]
    );
    const row = await closeRow(owner, id);
    expect(row.checks.vatState).toBe("not_prepared");
    expect(row.issues).toContain("VAT return not prepared");
    expect(row.readyToClose).toBe(false);
  });

  it("T-167: a non-registered non-member's off-stagger draft ending in the window is blocked", async () => {
    const owner = await h.createTenant({ name: "T167 OffStagger Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "T167 OffStagger Draft");
    await h.sql(`UPDATE companies SET tax_registration_type = 'Non-registered' WHERE id = $1`, [
      id,
    ]);
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, '2026-07-01', '2026-09-30', '2026-09-30', 'draft', $2)`,
      [id, owner.user.id]
    );
    // The frequency changes after the quarterly draft was created: no monthly period matches it.
    await h.sql(`UPDATE companies SET vat_filing_frequency = 'Monthly' WHERE id = $1`, [id]);
    const row = await closeRow(owner, id);
    expect(row.checks.vatState).toBe("not_prepared");
    expect(row.issues).toContain("VAT return not prepared");
    expect(row.readyToClose).toBe(false);
  });

  it("T-167: a non-registered non-member's off-stagger filed return stays not applicable", async () => {
    const owner = await h.createTenant({
      name: "T167 OffStagger Filed Firm",
      firmRole: "firm_owner",
    });
    const id = await firmClient(owner, "T167 OffStagger Filed");
    await h.sql(`UPDATE companies SET tax_registration_type = 'Non-registered' WHERE id = $1`, [
      id,
    ]);
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, '2026-07-01', '2026-09-30', '2026-09-30', 'filed', $2)`,
      [id, owner.user.id]
    );
    await h.sql(`UPDATE companies SET vat_filing_frequency = 'Monthly' WHERE id = $1`, [id]);
    const row = await closeRow(owner, id);
    expect(row.checks.vatState).toBe("not_applicable");
    expect(row.issues).not.toContain("VAT return not prepared");
    expect(row.readyToClose).toBe(true);
  });

  it("T-167: a filed return plus a stray draft for the same period stays not applicable", async () => {
    const owner = await h.createTenant({ name: "T167 T-167: a fil Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "T167 T-167: a fil");
    await h.sql(`UPDATE companies SET tax_registration_type = 'Non-registered' WHERE id = $1`, [
      id,
    ]);
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, '2026-07-01', '2026-09-30', '2026-09-30', 'filed', $2)`,
      [id, owner.user.id]
    );
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, '2026-07-01', '2026-09-30', '2026-09-30', 'draft', $2)`,
      [id, owner.user.id]
    );
    const row = await closeRow(owner, id);
    expect(row.checks.vatState).toBe("not_applicable");
    expect(row.issues).not.toContain("VAT return not prepared");
    expect(row.readyToClose).toBe(true);
  });

  it("T-167: a draft ending the day before the window stays not applicable", async () => {
    const owner = await h.createTenant({
      name: "T167 T-167: day-before Firm",
      firmRole: "firm_owner",
    });
    const id = await firmClient(owner, "T167 T-167: day-before");
    await h.sql(`UPDATE companies SET tax_registration_type = 'Non-registered' WHERE id = $1`, [
      id,
    ]);
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, '2026-06-01', '2026-06-30', '2026-06-30', 'draft', $2)`,
      [id, owner.user.id]
    );
    const row = await closeRow(owner, id);
    expect(row.checks.vatState).toBe("not_applicable");
    expect(row.issues).not.toContain("VAT return not prepared");
    expect(row.readyToClose).toBe(true);
  });

  it("T-167: a draft ending the day after the window stays not applicable", async () => {
    const owner = await h.createTenant({
      name: "T167 T-167: day-after Firm",
      firmRole: "firm_owner",
    });
    const id = await firmClient(owner, "T167 T-167: day-after");
    await h.sql(`UPDATE companies SET tax_registration_type = 'Non-registered' WHERE id = $1`, [
      id,
    ]);
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, '2026-10-01', '2026-10-01', '2026-10-01', 'draft', $2)`,
      [id, owner.user.id]
    );
    const row = await closeRow(owner, id);
    expect(row.checks.vatState).toBe("not_applicable");
    expect(row.issues).not.toContain("VAT return not prepared");
    expect(row.readyToClose).toBe(true);
  });

  it("a non-registered non-member with a TRN on the row and no returns stays not applicable", async () => {
    const owner = await h.createTenant({ name: "T162 NonReg NoRet Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "T162 NonReg No Returns");
    await h.sql(`UPDATE companies SET tax_registration_type = 'Non-registered' WHERE id = $1`, [
      id,
    ]);
    const row = await closeRow(owner, id);
    expect(row.checks.vatState).toBe("not_applicable");
    expect(row.issues).not.toContain("VAT return not prepared");
  });

  it("heuristic: with no group-carried period, a member's own prepared return decides (own stagger)", async () => {
    const owner = await h.createTenant({ name: "T129 Joined Firm", firmRole: "firm_owner" });
    const rep = await firmClient(owner, "T129 Rep Joined");
    const member = await firmClient(owner, "T129 Member Joined");
    await h.sql(`UPDATE companies SET vat_period_start_month = 2 WHERE id = $1`, [rep]);
    await makeGroup(owner, rep, [member]);
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status, created_by)
       VALUES ($1, '2026-07-01', '2026-09-30', '2026-09-30', 'filed', $2)`,
      [member, owner.user.id]
    );
    expect((await closeRow(owner, member)).checks.vatState).toBe("prepared");
  });

  it("an Annually company keeps the quarterly filing periods (one return per quarter)", async () => {
    const owner = await h.createTenant({ name: "T129 Annual Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "T129 Annually Client");
    await h.sql(`UPDATE companies SET vat_filing_frequency = 'Annually' WHERE id = $1`, [id]);
    const row = await closeRow(owner, id);
    expect(row.checks.vatState).toBe("not_prepared");
  });
});
