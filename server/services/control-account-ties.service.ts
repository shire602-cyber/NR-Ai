/**
 * Control-account ties for the month-end close (A4: M12).
 *
 * A control account must equal the sub-ledger it summarises. Each tie reads the sub-ledger from
 * its own source (never from the GL) and the control account from the reporting kernel, at the
 * period end:
 *
 *   receivables   1040 vs open invoices less unapplied credits (agedReceivables, settlement.ts)
 *   payables      2010 vs open bills less unapplied vendor credits (agedPayables)
 *   inventory     1070 and every product inventory account vs the stock valuation at the period
 *                 end (B1: NM5): the products' stock value less the value of movements dated
 *                 after the period end
 *   vat           the period's VAT 201 vs the VAT control accounts (computeVat201 reconciliation:
 *                 unexplained output / input difference)
 *   pension       2032 vs contributions of approved payroll runs less pension payments
 *   gratuity      2036 vs opening provisions + run accruals - provisions cleared by settlements
 *                 (B1: NM3: the provision used for the gratuity and any excess released)
 *   salaries      2030 vs postings from payroll documents (a manual journal to 2030 breaks it)
 *   grni          2015 vs goods received on purchase orders and not yet billed (D1: N7), read
 *                 from inventory_grni (received less cleared value) rolled back to the period end
 *   fixed_assets  property, plant and equipment (fixed-asset sub-type accounts and every account
 *                 an asset posts to) vs the register's net book value at the period end of the
 *                 capitalised assets (D1: N3)
 *
 * A tie with no activity on either side is reported as `applicable: false`.
 */
import { pool } from "../db";
import { ledgerQueryable } from "../ledger/tx";
import type { LedgerTx } from "../ledger/types";
import {
  accountTotals,
  agedPayables,
  agedReceivables,
  loadAccounts,
  runReportReads,
  type Queryable,
} from "../reporting";
import { computeVat201, type VatComputation } from "../tax/vat-engine";
import { inputEffect } from "../tax/vat-boxes";
import { assetRegister } from "./fixed-assets";
import { computeFxExposure, type FxExposure } from "./fx/exposure";
import { addDaysIso } from "./fx/rates";
import { getEffectiveLock } from "./period-lock.service";

export type ControlTieKey =
  | "receivables"
  | "payables"
  | "inventory"
  | "vat"
  | "pension"
  | "gratuity"
  | "salaries"
  | "grni"
  | "fixed_assets";

export interface ControlTie {
  key: ControlTieKey;
  label: string;
  accountCode: string | null;
  glBalance: number;
  subledgerBalance: number;
  difference: number;
  applicable: boolean;
  reconciled: boolean;
  /**
   * T-771: set on the `vat` tie only. Per-document drift between the input VAT the VAT engine
   * files for a source and the input VAT its journal entries post to the GL. Informational: it
   * does not change `reconciled`, and no VAT 201 figure reads it.
   */
  sourceDrift?: VatSourceDrift[];
  /**
   * T-2008: set on the `receivables` and `payables` ties only. True when the unrealised FX
   * revaluation stored in the GL (the aging report's fxRevaluation) differs by more than one
   * fil from the revaluation the FX exposure engine computes today for the period end, for
   * example after a payment or void back-dated on or before the revaluation date. The tie
   * itself can still pass because it compares the GL with an aging total that includes the
   * stored (stale) revaluation. Reporting only: nothing is posted.
   */
  fxRevaluationStale?: boolean;
  /**
   * T-2018: with `fxRevaluationStale`, true when the next day (the revaluation's reversal date)
   * is in a hard-locked period, so undoing and re-running the revaluation is refused until that
   * period is unlocked. The stale difference is still reported.
   */
  fxRevaluationNextPeriodLocked?: boolean;
}

export interface VatSourceDrift {
  sourceType: "vendor_debit_note";
  sourceId: string;
  reference: string | null;
  vendorName: string | null;
  date: string;
  /** Input VAT reversed per the VAT engine (vendor_debit_notes.recoverable_vat_amount), in the company's functional currency. */
  engineInputVat: number;
  /** Input VAT reversed per the 1050 / input-VAT lines of the note's journal entries, in the company's functional currency. */
  glInputVat: number;
  /** glInputVat - engineInputVat. */
  difference: number;
}

const aed = (f: number) => (Object.is(f / 100, -0) ? 0 : f / 100);
const fils = (v: unknown) => Math.round((Number(v) || 0) * 100);
const LOCAL = (col: string) => `((${col} + interval '4 hours')::date)`;

async function glCredit(
  companyId: string,
  code: string,
  asOf: string,
  q: Queryable
): Promise<number | null> {
  const acct = (await loadAccounts(companyId, q)).find((a) => a.code === code);
  if (!acct) return null;
  const t = (await accountTotals(companyId, { to: asOf }, q)).get(acct.id);
  return t ? t.credit - t.debit : 0;
}

/**
 * T-771: per-source tie of the VAT engine to the GL for vendor debit notes. The engine reads the
 * note's stored recoverable VAT; the GL has the 1050 lines actually posted (the note's entry and
 * any T-696 correction, not reversed). Returns the notes of the period where the two differ.
 * Read-only: it reads the engine's contributions and one SQL aggregate, and changes no figure.
 * Intra-group notes (eliminated by the engine on purpose) and void notes are skipped.
 */
export async function vatDebitNoteDrift(
  companyId: string,
  from: string,
  to: string,
  vat: Pick<VatComputation, "contributions" | "excluded">,
  q: Queryable
): Promise<VatSourceDrift[]> {
  const eliminated = new Set(
    vat.excluded.intraGroup
      .filter((x) => x.sourceType === "vendor_debit_note")
      .map((x) => x.sourceId)
  );
  const engine = new Map<string, number>();
  for (const c of vat.contributions) {
    if (c.sourceType !== "vendor_debit_note") continue;
    // Debit-note contributions are negative input VAT; the GL credits 1050 for the same amount.
    engine.set(c.sourceId, (engine.get(c.sourceId) ?? 0) - inputEffect(c.baseBoxes ?? c.boxes));
  }
  const { rows } = await q.query(
    `SELECT n.id::text AS id, n.debit_note_number, n.vendor_name, n.note_date::date::text AS d,
            COALESCE((
              SELECT SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100))
                FROM journal_entries je
                JOIN journal_lines jl ON jl.entry_id = je.id
                JOIN accounts a ON a.id = jl.account_id
               WHERE je.company_id = n.company_id AND je.status = 'posted'
                 AND je.reversed_by_entry_id IS NULL AND je.entry_kind <> 'reversal'
                 AND je.source IN ('vendor_debit_note', 'vendor_debit_note_vat_fix')
                 AND je.source_id = n.id
                 AND (a.code = '1050' OR (a.is_vat_account AND a.vat_type = 'input'))
            ), 0)::bigint AS gl_fils
       FROM vendor_debit_notes n
      WHERE n.company_id = $1 AND n.status <> 'void'
        AND n.note_date::date >= $2::date AND n.note_date::date <= $3::date
      ORDER BY n.note_date, n.id`,
    [companyId, from, to]
  );
  const out: VatSourceDrift[] = [];
  for (const r of rows as Array<Record<string, string>>) {
    if (eliminated.has(r.id)) continue;
    const glFils = Number(r.gl_fils);
    const engineFils = engine.get(r.id) ?? 0;
    if (glFils === engineFils) continue;
    out.push({
      sourceType: "vendor_debit_note",
      sourceId: r.id,
      reference: r.debit_note_number ?? null,
      vendorName: r.vendor_name ?? null,
      date: r.d,
      engineInputVat: aed(engineFils),
      glInputVat: aed(glFils),
      difference: aed(glFils - engineFils),
    });
  }
  return out;
}

function tie(
  key: ControlTieKey,
  label: string,
  accountCode: string | null,
  glFils: number,
  subFils: number
): ControlTie {
  return {
    key,
    label,
    accountCode,
    glBalance: aed(glFils),
    subledgerBalance: aed(subFils),
    difference: aed(glFils - subFils),
    applicable: glFils !== 0 || subFils !== 0,
    reconciled: glFils === subFils,
  };
}

/**
 * B1 (NM5): inventory control accounts (1070 and each stocked product's inventory account) vs the
 * stock valuation at `asOf`. The valuation is the products' current stock value less the value
 * movements dated after `asOf` added (each movement records its stock-value delta), so it is
 * read from the stock records, never from the GL. An opening balance on 1070 with no stock behind
 * it (S8) is a difference here.
 */
async function inventoryTie(companyId: string, asOf: string, q: Queryable): Promise<ControlTie> {
  const { rows } = await q.query(
    `SELECT
       (SELECT COALESCE(SUM(ROUND(COALESCE(p.stock_value, 0) * 100)), 0)
          FROM products p
         WHERE p.company_id = $1 AND p.product_type = 'inventory'
           AND p.track_inventory IS NOT FALSE)::bigint AS current_fils,
       (SELECT COALESCE(SUM(ROUND(COALESCE(m.total_cost, 0) * 100)), 0)
          FROM inventory_movements m
          JOIN products p ON p.id = m.product_id
         WHERE m.company_id = $1 AND p.product_type = 'inventory'
           AND p.track_inventory IS NOT FALSE
           AND COALESCE(m.movement_date, ${LOCAL("m.created_at")}) > $2::date)::bigint AS later_fils,
       ARRAY(SELECT DISTINCT p.inventory_account_id::text FROM products p
              WHERE p.company_id = $1 AND p.inventory_account_id IS NOT NULL) AS account_ids`,
    [companyId, asOf]
  );
  const r = rows[0] as { current_fils: string; later_fils: string; account_ids: string[] | null };
  const accounts = await loadAccounts(companyId, q);
  const ids = new Set<string>(r.account_ids ?? []);
  for (const a of accounts) if (a.code === "1070") ids.add(a.id);
  const totals = await accountTotals(companyId, { to: asOf }, q);
  let glFils = 0;
  for (const id of ids) {
    const t = totals.get(id);
    if (t) glFils += t.debit - t.credit;
  }
  return tie(
    "inventory",
    "Inventory vs stock valuation",
    "1070",
    glFils,
    Number(r.current_fils) - Number(r.later_fils)
  );
}

/**
 * D1 (N7): goods received not invoiced (2015) vs the purchase-order receipts not yet billed. The
 * sub-ledger is inventory_grni (received less cleared value per PO line) as it stands now, rolled
 * back to `asOf` by the receipts (po_receipt, po_grni_restore movements) and bill clearances
 * (grni_clear movements and their reversals) dated after it. A GRNI credit with no receipt
 * behind it (a manual stock purchase credited to 2015 before D1) is a difference here.
 */
async function grniTie(companyId: string, asOf: string, q: Queryable): Promise<ControlTie | null> {
  const { rows } = await q.query(
    `SELECT
       (SELECT COALESCE(SUM(ROUND((COALESCE(g.received_value, 0) - COALESCE(g.cleared_value, 0)) * 100)), 0)
          FROM inventory_grni g WHERE g.company_id = $1)::bigint AS open_fils,
       (SELECT COALESCE(SUM(ROUND(COALESCE(m.total_cost, 0) * 100)), 0)
          FROM inventory_movements m
         WHERE m.company_id = $1 AND m.source_type IN ('po_receipt', 'po_grni_restore')
           AND m.type <> 'reversal'
           AND COALESCE(m.movement_date, ${LOCAL("m.created_at")}) > $2::date)::bigint AS received_after,
       (SELECT COALESCE(SUM(ROUND(COALESCE(NULLIF(m.meta->>'clearedFils', '')::numeric, 0))), 0)
          FROM inventory_movements m
         WHERE m.company_id = $1 AND m.type = 'grni_clear'
           AND COALESCE(m.movement_date, ${LOCAL("m.created_at")}) > $2::date)::bigint AS cleared_after,
       (SELECT COALESCE(SUM(ROUND(COALESCE(NULLIF(o.meta->>'clearedFils', '')::numeric, 0))), 0)
          FROM inventory_movements m
          JOIN inventory_movements o ON o.id = m.reverses_movement_id AND o.type = 'grni_clear'
         WHERE m.company_id = $1 AND m.type = 'reversal'
           AND COALESCE(m.movement_date, ${LOCAL("m.created_at")}) > $2::date)::bigint AS unclear_after`,
    [companyId, asOf]
  );
  const r = rows[0] as Record<string, string>;
  const sub =
    Number(r.open_fils) -
    Number(r.received_after) +
    Number(r.cleared_after) -
    Number(r.unclear_after);
  const gl = await glCredit(companyId, "2015", asOf, q);
  if (gl === null) return null;
  return tie(
    "grni",
    "Goods received not invoiced vs purchase-order receipts not billed",
    "2015",
    gl,
    sub
  );
}

/**
 * D1 (N3): property, plant and equipment in the GL vs the asset register at `asOf` (net book
 * value of the capitalised assets: cost and revaluation less accumulated depreciation and
 * impairment). PPE on the GL with no asset behind it (an opening balance never imported into the
 * register) or an asset whose capitalisation is not on the GL is a difference here.
 */
async function fixedAssetsTie(companyId: string, asOf: string, q: Queryable): Promise<ControlTie> {
  const { rows } = await q.query(
    `SELECT id FROM accounts WHERE company_id = $1 AND sub_type = 'fixed_asset'
     UNION SELECT cost_account_id FROM fixed_assets WHERE company_id = $1 AND cost_account_id IS NOT NULL
     UNION SELECT accumulated_account_id FROM fixed_assets
      WHERE company_id = $1 AND accumulated_account_id IS NOT NULL`,
    [companyId]
  );
  const totals = await accountTotals(companyId, { to: asOf }, q);
  let glFils = 0;
  for (const r of rows as Array<{ id: string }>) {
    const t = totals.get(r.id);
    if (t) glFils += t.debit - t.credit;
  }
  let subFils = 0;
  for (const a of await assetRegister(companyId, asOf, q)) {
    if (a.capitalized) subFils += Math.round(a.bookNetBookValue * 100);
  }
  return tie(
    "fixed_assets",
    "Property, plant and equipment vs the asset register",
    "1290",
    glFils,
    subFils
  );
}

async function payrollTablesExist(q: Queryable): Promise<boolean> {
  const r = await q.query(`SELECT to_regclass('public.payroll_runs') IS NOT NULL AS ok`);
  return r.rows[0]?.ok === true;
}

export async function controlAccountTies(
  companyId: string,
  periodStart: string,
  periodEnd: string,
  tx?: LedgerTx,
  /** T-2008: the period-end FX exposure when the caller already computed it (month-end step 10). */
  opts: { exposure?: FxExposure } = {}
): Promise<ControlTie[]> {
  const q = tx ? ledgerQueryable(tx) : pool;
  const out: ControlTie[] = [];
  const [ar, ap] = await runReportReads(
    q,
    () => agedReceivables({ companyId, asOf: periodEnd }, q),
    () => agedPayables({ companyId, asOf: periodEnd }, q)
  );
  // T-2008: the stored revaluation (aging fxRevaluation) against what the exposure engine
  // computes now. Receivable gains add to the receivable balance; the aging payable figure is
  // the liability increase, i.e. the negative of the engine's payable gain. Only checked when an
  // active (not undone) revaluation exists at the period end, and not in a hard-locked period,
  // where "undo it and run it again" cannot be done (a soft lock still allows it with a reason).
  const FX_TOLERANCE_FILS = 1;
  let arStale = false;
  let apStale = false;
  let nextPeriodLocked = false;
  const active = await q.query(
    `SELECT 1 FROM fx_revaluations
      WHERE company_id = $1 AND as_of = $2::date AND status <> 'undone' LIMIT 1`,
    [companyId, periodEnd]
  );
  const lock = active.rows.length > 0 ? await getEffectiveLock(companyId, periodEnd, tx) : null;
  if (active.rows.length > 0 && lock?.lockType !== "hard") {
    const exposure = opts.exposure ?? (await computeFxExposure(companyId, periodEnd, {}, tx));
    arStale = Math.abs(fils(ar.fxRevaluation) - exposure.totals.receivableFils) > FX_TOLERANCE_FILS;
    apStale = Math.abs(fils(ap.fxRevaluation) + exposure.totals.payableFils) > FX_TOLERANCE_FILS;
    // T-2018: run and undo also need the reversal date (the next day) unlocked.
    if (arStale || apStale) {
      const next = await getEffectiveLock(companyId, addDaysIso(periodEnd, 1), tx);
      nextPeriodLocked = next?.lockType === "hard";
    }
  }
  out.push(
    tie(
      "receivables",
      "Accounts receivable vs open invoices",
      ar.reconciliation.controlAccountCode,
      fils(ar.reconciliation.glBalance),
      fils(ar.reconciliation.adjustedAgingTotal)
    ),
    tie(
      "payables",
      "Accounts payable vs open bills",
      ap.reconciliation.controlAccountCode,
      fils(ap.reconciliation.glBalance),
      fils(ap.reconciliation.adjustedAgingTotal)
    )
  );

  out[0].fxRevaluationStale = arStale;
  out[1].fxRevaluationStale = apStale;
  out[0].fxRevaluationNextPeriodLocked = arStale && nextPeriodLocked;
  out[1].fxRevaluationNextPeriodLocked = apStale && nextPeriodLocked;

  out.push(await inventoryTie(companyId, periodEnd, q));
  const grni = await grniTie(companyId, periodEnd, q);
  if (grni) out.push(grni);
  out.push(await fixedAssetsTie(companyId, periodEnd, q));

  let vatComputed: VatComputation | null = null;
  try {
    const vatInput = {
      companyId,
      from: periodStart,
      to: periodEnd,
      allowIncomplete: true,
    };
    const vat = tx
      ? await tx.transaction((savepoint) => computeVat201(vatInput, savepoint))
      : await computeVat201(vatInput);
    const r = vat.reconciliation;
    // Both sides as net VAT payable for the period; the difference is the unexplained part.
    const ledgerNet = r.ledgerOutputVatFils - r.ledgerInputVatFils;
    const unexplained = r.unexplainedOutputFils - r.unexplainedInputFils;
    const vatTie = tie(
      "vat",
      "VAT control accounts vs VAT 201",
      null,
      ledgerNet,
      ledgerNet - unexplained
    );
    vatComputed = vat;
    out.push(vatTie);
    if (r.unexplainedOutputFils !== 0 && r.unexplainedInputFils !== 0 && unexplained === 0) {
      // Offsetting output and input differences still mean the return does not tie.
      const t = out[out.length - 1];
      t.reconciled = false;
      t.difference = aed(r.unexplainedOutputFils);
    }
  } catch {
    // No VAT configuration (unregistered company): nothing to tie.
  }
  // T-771: informational per-source drift, in its own savepoint with its own catch so a failure
  // here never drops the vat tie or aborts the caller's transaction.
  if (vatComputed) {
    const computed = vatComputed;
    const vatTie = out.find((t) => t.key === "vat");
    try {
      vatTie!.sourceDrift = tx
        ? await tx.transaction((sp) =>
            vatDebitNoteDrift(companyId, periodStart, periodEnd, computed, ledgerQueryable(sp))
          )
        : await vatDebitNoteDrift(companyId, periodStart, periodEnd, computed, pool);
    } catch {
      // Drift is advisory; the tie itself stands without it.
    }
  }

  if (!(await payrollTablesExist(q))) return out;

  const pensionGl = await glCredit(companyId, "2032", periodEnd, q);
  const pension = await q.query(
    `SELECT
       (SELECT COALESCE(SUM(pi.pension_employee + pi.pension_employer), 0)
          FROM payroll_items pi
          JOIN payroll_runs pr ON pr.id = pi.payroll_run_id
          JOIN journal_entries je ON je.id = pr.journal_entry_id
         WHERE pr.company_id = $1 AND pr.status IN ('approved', 'paid')
           AND je.status = 'posted' AND ${LOCAL("je.date")} <= $2::date)::text AS accrued,
       (SELECT COALESCE(SUM(amount), 0) FROM payroll_pension_payments
         WHERE company_id = $1 AND status = 'posted' AND payment_date <= $2::date)::text AS paid`,
    [companyId, periodEnd]
  );
  if (pensionGl !== null) {
    out.push(
      tie(
        "pension",
        "Pension payable (GPSSA / ADPF) vs contributions not yet paid",
        "2032",
        pensionGl,
        fils(pension.rows[0].accrued) - fils(pension.rows[0].paid)
      )
    );
  }

  const gratuityGl = await glCredit(companyId, "2036", periodEnd, q);
  const gratuity = await q.query(
    `SELECT
       (SELECT COALESCE(SUM(opening_gratuity_provision), 0) FROM employees
         WHERE company_id = $1 AND opening_gratuity_provision IS NOT NULL
           AND (opening_gratuity_as_of IS NULL OR opening_gratuity_as_of <= $2::date))::text AS opening,
       (SELECT COALESCE(SUM(pi.gratuity_accrual), 0)
          FROM payroll_items pi
          JOIN payroll_runs pr ON pr.id = pi.payroll_run_id
          JOIN journal_entries je ON je.id = pr.journal_entry_id
         WHERE pr.company_id = $1 AND pr.status IN ('approved', 'paid')
           AND je.status = 'posted' AND ${LOCAL("je.date")} <= $2::date)::text AS accrued,
       (SELECT COALESCE(SUM(GREATEST(0, COALESCE(
                 NULLIF(s.breakdown->>'provisionAccrued', '')::numeric,
                 s.gratuity_provision_used))), 0)
          FROM payroll_settlements s
          JOIN journal_entries je ON je.id = s.journal_entry_id
         WHERE s.company_id = $1 AND s.status <> 'reversed'
           AND je.status = 'posted' AND ${LOCAL("je.date")} <= $2::date)::text AS used`,
    [companyId, periodEnd]
  );
  if (gratuityGl !== null) {
    const g = gratuity.rows[0];
    out.push(
      tie(
        "gratuity",
        "Gratuity provision vs employee entitlements accrued",
        "2036",
        gratuityGl,
        fils(g.opening) + fils(g.accrued) - fils(g.used)
      )
    );
  }

  const salariesGl = await glCredit(companyId, "2030", periodEnd, q);
  if (salariesGl !== null) {
    const fromPayroll = await q.query(
      `SELECT COALESCE(SUM(ROUND(jl.credit * 100) - ROUND(jl.debit * 100)), 0)::bigint AS f
         FROM journal_lines jl
         JOIN journal_entries je ON je.id = jl.entry_id
         JOIN accounts a ON a.id = jl.account_id
         LEFT JOIN journal_entries orig ON je.source = 'reversal' AND orig.id::text = je.source_id::text
        WHERE je.company_id = $1 AND je.status = 'posted' AND a.code = '2030'
          AND ${LOCAL("je.date")} <= $2::date
          AND COALESCE(orig.source, je.source) LIKE 'payroll%'`,
      [companyId, periodEnd]
    );
    out.push(
      tie(
        "salaries",
        "Salaries payable vs payroll runs and settlements",
        "2030",
        salariesGl,
        Number(fromPayroll.rows[0]?.f ?? 0)
      )
    );
  }
  return out;
}
