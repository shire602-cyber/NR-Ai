/**
 * Firm bookkeeper dashboard & value-ops VAT registration gating:
 * clients marked taxRegistrationType "Non-registered" with no saved open VAT return are not
 * flagged overdue, have no MISSING-return penalty, and are excluded from vatDue28Days; a saved
 * unfiled return still flags; unset taxRegistrationType behaves identically to registered clients.
 */
import { describe, expect, it } from "vitest";
import { useHarness, type Tenant } from "./harness";
import { dubaiDaysAgo, dubaiToday } from "../helpers/dates";

const h = useHarness();

// Pick the quarterly stagger where Dubai today falls in month 3 of the open quarter, so the
// most-recently-ended period's due date (28 days after quarter end) is always >30 days in the past.
const pastDueStartMonth = (Number(dubaiToday().slice(5, 7)) % 3) + 1;

async function nrOwner() {
  return h.createTenant({ name: "VatRegOwner", firmRole: "firm_owner" });
}

async function createClient(owner: Tenant, name: string, extra: Record<string, unknown> = {}) {
  const r = await owner.as.post("/api/firm/clients", { name, ...extra });
  expect(r.status, r.text).toBe(201);
  return r.body as { id: string; name: string };
}

type BookkeeperClient = {
  companyId: string;
  vat: {
    status: string;
    daysTilDue: number | null;
    dueDate: string | null;
    blockers: string[];
  };
};

type ValueOpsClientRow = {
  companyId: string;
  scores: {
    auditDefense: number;
    penaltyRisk: number;
    migrationReadiness: number;
  };
  status: {
    latestVatStatus: string | null;
    vatFilingRecorded: boolean;
    daysToVatDue: number | null;
  };
};

describe("firm bookkeeper dashboard and value-ops VAT registration gating", () => {
  it("[FP-COMMAND] non-registered client with no vat_returns is on_track with no due window, excluded from vatDue28Days, and has no MISSING-return penalty in value-ops", async () => {
    const owner = await nrOwner();
    const beforeBk = await owner.as.get("/api/firm/bookkeeper-dashboard");
    expect(beforeBk.status, beforeBk.text).toBe(200);
    const beforeVatDue28 = beforeBk.body.summary.vatDue28Days as number;

    const nonReg = await createClient(owner, "FP Non-Registered No Return LLC", {
      taxRegistrationType: "Non-registered",
      vatPeriodStartMonth: pastDueStartMonth,
    });

    const bk = await owner.as.get("/api/firm/bookkeeper-dashboard");
    expect(bk.status, bk.text).toBe(200);
    const row = (bk.body.clients as BookkeeperClient[]).find((c) => c.companyId === nonReg.id);
    expect(row).toBeDefined();
    expect(row!.vat.status).toBe("on_track");
    expect(row!.vat.daysTilDue).toBeNull();
    expect(row!.vat.dueDate).toBeNull();
    expect(row!.vat.blockers).not.toContain("Missing VAT TRN");
    expect(bk.body.summary.vatDue28Days).toBe(beforeVatDue28);

    // Compare against an otherwise-identical unset (registered-by-default) client in value-ops:
    // with !vatExpected, missing-TRN (18/10/15) and missing-return (!vat 18 + vatOpen 10) are skipped.
    const registered = await createClient(owner, "FP Baseline Registered Peer LLC", {
      vatPeriodStartMonth: pastDueStartMonth,
    });
    const vo = await owner.as.get("/api/firm/value-ops");
    expect(vo.status, vo.text).toBe(200);
    const voClients = vo.body.clients as ValueOpsClientRow[];
    const nonRegVo = voClients.find((c) => c.companyId === nonReg.id);
    const regVo = voClients.find((c) => c.companyId === registered.id);
    expect(nonRegVo).toBeDefined();
    expect(regVo).toBeDefined();
    // 100 - 10 (!hasArchivedReturn) - 10 (no bank statements) = 80 (no TRN/!vat/vatOpen penalties)
    expect(nonRegVo!.scores.auditDefense).toBe(80);
    // 100 - 18 (!trn) - 18 (!vat) - 10 (vatOpen) - 10 (!hasArchivedReturn) - 10 (no bank statements) = 34
    expect(regVo!.scores.auditDefense).toBe(34);
    // 80 - 34 = 46 (18 missing TRN + 18 missing return + 10 vatOpen)
    expect(nonRegVo!.scores.auditDefense - regVo!.scores.auditDefense).toBe(46);
    // 0 (no VAT overdue/due soon) + 0 (TRN skipped: !vatExpected) + 5 (!corporateTaxId) = 5
    expect(nonRegVo!.scores.penaltyRisk).toBe(5);
    // 0 (no VAT overdue/due soon) + 10 (!trn) + 5 (!corporateTaxId) = 15
    expect(regVo!.scores.penaltyRisk).toBe(15);
    // 100 - 0 (TRN skipped) - 12 (no contact) - 18 (no bank) - 12 (no inv) - 12 (no rcpt) - 14 (!onboarded) - 10 (no docs) = 22
    expect(nonRegVo!.scores.migrationReadiness).toBe(22);
    // 100 - 15 (!trn) - 12 (no contact) - 18 (no bank) - 12 (no inv) - 12 (no rcpt) - 14 (!onboarded) - 10 (no docs) = 7
    expect(regVo!.scores.migrationReadiness).toBe(7);
  });

  it("[FP-COMMAND] non-registered client with a saved unfiled past-due return still flags as overdue/critical", async () => {
    const owner = await nrOwner();
    const beforeBk = await owner.as.get("/api/firm/bookkeeper-dashboard");
    expect(beforeBk.status, beforeBk.text).toBe(200);
    const beforeVatDue28 = beforeBk.body.summary.vatDue28Days as number;

    const deregistered = await createClient(owner, "FP Non-Registered Saved Return LLC", {
      taxRegistrationType: "Non-registered",
      vatPeriodStartMonth: pastDueStartMonth,
    });
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status,
                                box14_payable_tax, created_by)
       VALUES ($1, $2, $3, $4, 'draft', 15000, $5)`,
      [deregistered.id, dubaiDaysAgo(150), dubaiDaysAgo(60), dubaiDaysAgo(30), owner.user.id]
    );

    const bk = await owner.as.get("/api/firm/bookkeeper-dashboard");
    expect(bk.status, bk.text).toBe(200);
    const row = (bk.body.clients as BookkeeperClient[]).find(
      (c) => c.companyId === deregistered.id
    );
    expect(row).toBeDefined();
    expect(row!.vat.status).not.toBe("on_track");
    expect(row!.vat.status).toBe("critical");
    expect(row!.vat.daysTilDue).not.toBeNull();
    expect(row!.vat.daysTilDue!).toBeLessThan(0);
    expect(bk.body.summary.vatDue28Days).toBe(beforeVatDue28 + 1);

    const vo = await owner.as.get("/api/firm/value-ops");
    expect(vo.status, vo.text).toBe(200);
    const voRow = (vo.body.clients as ValueOpsClientRow[]).find(
      (c) => c.companyId === deregistered.id
    );
    expect(voRow).toBeDefined();
    // Saved unfiled overdue return makes vatExpected = true:
    // 100 - 18 (!trn) - 10 (vatOpen) - 10 (!hasArchivedReturn) - 10 (no bank statements) = 52
    expect(voRow!.scores.auditDefense).toBe(52);
    // 45 (vatOverdue) + 10 (!trn) + 5 (!corporateTaxId) = 60
    expect(voRow!.scores.penaltyRisk).toBe(60);
    // 100 - 15 (!trn) - 12 (no contact) - 18 (no bank) - 12 (no inv) - 12 (no rcpt) - 14 (!onboarded) - 10 (no docs) = 7
    expect(voRow!.scores.migrationReadiness).toBe(7);
  });

  it("[FP-COMMAND] non-registered client with latest return filed and earlier saved draft past due still flags in bookkeeper and value-ops", async () => {
    const owner = await nrOwner();
    const beforeBk = await owner.as.get("/api/firm/bookkeeper-dashboard");
    expect(beforeBk.status, beforeBk.text).toBe(200);
    const beforeVatDue28 = beforeBk.body.summary.vatDue28Days as number;

    const mixed = await createClient(owner, "FP Non-Registered Q2 Filed Q1 Draft LLC", {
      taxRegistrationType: "Non-registered",
      vatPeriodStartMonth: pastDueStartMonth,
    });
    // Earlier saved draft past due (Q1)
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status,
                                box14_payable_tax, created_by)
       VALUES ($1, $2, $3, $4, 'draft', 12000, $5)`,
      [mixed.id, dubaiDaysAgo(210), dubaiDaysAgo(120), dubaiDaysAgo(90), owner.user.id]
    );
    // Later saved FILED return (Q2) with FTA reference and period_end after plannedVat.periodEnd
    await h.sql(
      `INSERT INTO vat_returns (company_id, period_start, period_end, due_date, status,
                                fta_reference_number, box14_payable_tax, created_by)
       VALUES ($1, $2, $3, $4, 'filed', 'FTA-2026-Q2-001', 5000, $5)`,
      [mixed.id, dubaiDaysAgo(100), dubaiDaysAgo(10), dubaiDaysAgo(1), owner.user.id]
    );

    const bk = await owner.as.get("/api/firm/bookkeeper-dashboard");
    expect(bk.status, bk.text).toBe(200);
    const row = (bk.body.clients as BookkeeperClient[]).find((c) => c.companyId === mixed.id);
    expect(row).toBeDefined();
    expect(row!.vat.status).toBe("critical");
    expect(row!.vat.daysTilDue).not.toBeNull();
    expect(row!.vat.daysTilDue!).toBeLessThan(0);
    expect(bk.body.summary.vatDue28Days).toBe(beforeVatDue28 + 1);

    const vo = await owner.as.get("/api/firm/value-ops");
    expect(vo.status, vo.text).toBe(200);
    const voRow = (vo.body.clients as ValueOpsClientRow[]).find((c) => c.companyId === mixed.id);
    expect(voRow).toBeDefined();
    expect(voRow!.status.latestVatStatus).toBe("draft");
    expect(voRow!.status.vatFilingRecorded).toBe(false);
    expect(voRow!.status.daysToVatDue).not.toBeNull();
    expect(voRow!.status.daysToVatDue!).toBeLessThan(0);
    // Oldest outstanding Q1 draft drives vatExpected = true and vatOpen/vatOverdue/TRN penalties:
    // 100 - 18 (!trn) - 10 (vatOpen) - 10 (!hasArchivedReturn) - 10 (no bank statements) = 52
    expect(voRow!.scores.auditDefense).toBe(52);
    // 45 (vatOverdue) + 10 (!trn) + 5 (!corporateTaxId) = 60
    expect(voRow!.scores.penaltyRisk).toBe(60);
    // 100 - 15 (!trn) - 12 (no contact) - 18 (no bank) - 12 (no inv) - 12 (no rcpt) - 14 (!onboarded) - 10 (no docs) = 7
    expect(voRow!.scores.migrationReadiness).toBe(7);
  });

  it("[FP-COMMAND] client with unset taxRegistrationType and no return keeps existing overdue behaviour", async () => {
    const owner = await nrOwner();
    const beforeBk = await owner.as.get("/api/firm/bookkeeper-dashboard");
    expect(beforeBk.status, beforeBk.text).toBe(200);
    const beforeVatDue28 = beforeBk.body.summary.vatDue28Days as number;

    const unset = await createClient(owner, "FP Unset Tax Type Client LLC", {
      vatPeriodStartMonth: pastDueStartMonth,
    });

    const bk = await owner.as.get("/api/firm/bookkeeper-dashboard");
    expect(bk.status, bk.text).toBe(200);
    const row = (bk.body.clients as BookkeeperClient[]).find((c) => c.companyId === unset.id);
    expect(row).toBeDefined();
    expect(row!.vat.status).toBe("critical");
    expect(row!.vat.daysTilDue).not.toBeNull();
    expect(row!.vat.daysTilDue!).toBeLessThan(0);
    expect(row!.vat.blockers).toContain("Missing VAT TRN");
    expect(bk.body.summary.vatDue28Days).toBe(beforeVatDue28 + 1);

    const vo = await owner.as.get("/api/firm/value-ops");
    expect(vo.status, vo.text).toBe(200);
    const voRow = (vo.body.clients as ValueOpsClientRow[]).find((c) => c.companyId === unset.id);
    expect(voRow).toBeDefined();
    // 100 - 18 (!trn) - 18 (!vat) - 10 (vatOpen) - 10 (!hasArchivedReturn) - 10 (no bank statements) = 34
    expect(voRow!.scores.auditDefense).toBe(34);
  });
});
