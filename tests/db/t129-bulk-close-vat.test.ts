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
    await h.sql(`UPDATE companies SET trn_vat_number = NULL WHERE id = $1`, [id]);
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

  it("an Annually company keeps the quarterly filing periods (one return per quarter)", async () => {
    const owner = await h.createTenant({ name: "T129 Annual Firm", firmRole: "firm_owner" });
    const id = await firmClient(owner, "T129 Annually Client");
    await h.sql(`UPDATE companies SET vat_filing_frequency = 'Annually' WHERE id = $1`, [id]);
    const row = await closeRow(owner, id);
    expect(row.checks.vatState).toBe("not_prepared");
  });
});
