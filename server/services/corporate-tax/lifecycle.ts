/**
 * Corporate-tax return lifecycle (W4-A: R08-04, R08-09, R08-19).
 *
 *   draft ──compute──▶ computed ──review──▶ reviewed ──file──▶ filed ──▶ paid
 *     │                  ▲   │                 │                 │        │
 *     └──void            │   └──void           └──(un-review)────┘        │
 *                        │                                     amend (copy)
 *
 * - Every transition is one conditional UPDATE (status = from) and one audit
 *   row; a lost race answers 409.
 * - Filed / paid / amended / void returns are immutable. Amending copies the
 *   return into a new draft that references the original; the original
 *   becomes `amended` and its CT provision entry is reversed.
 * - The reviewer must differ from the preparer (single-member companies may
 *   self-review; the audit row records it).
 * - Filing optionally posts the CT provision (Dr tax expense / Cr CT payable)
 *   through server/ledger. Nothing here submits anything to the FTA.
 * - A4 (M2, IAS 12.12): the current-tax liability is recognised at the
 *   reporting date, before the return is filed: `accrueCtReturn` posts the
 *   computed tax as a year-end accrual dated period end (source
 *   `corporate_tax_accrual`; re-accruing reverses the previous accrual first).
 *   Filing then posts only the true-up (filed tax - accrued tax), dated period
 *   end while that period is open, else on the filing date as a prior-period
 *   under/over-provision (IAS 8.36 change in estimate).
 */
import { journalLine, journalMemo } from "@shared/journal-memo";
import { eq, sql, type SQL } from "drizzle-orm";
import type { Request } from "express";
import { pool } from "../../db";
import { DomainError } from "../../errors";
import {
  defineMachine,
  assertTransition,
  postJournal,
  reverseBySource,
  reverseEntry,
  withLedgerTx,
  type LedgerTx,
} from "../../ledger";
import { recordAudit } from "../audit.service";
import { captureException } from "../monitoring";
import { storage } from "../../storage";
import { assertDifferentActor, companyHasSingleMember } from "../../middleware/companyRolePolicy";
import { corporateTaxReturns, type CorporateTaxReturn } from "../../../shared/schema";
import { computeReturnState, uaeIsoDate, type ComputeOverrides } from "./engine";
import { assertCtFunctionalCurrencyAed, ensureCtTagAccounts } from "./repository";
import { assertPeriodNotLocked, isPeriodLocked } from "../period-lock.service";
import { uaeToday } from "./deadlines";

export const CT_RETURN_STATES = [
  "draft",
  "computed",
  "reviewed",
  "filed",
  "paid",
  "amended",
  "void",
] as const;
export type CtReturnStatus = (typeof CT_RETURN_STATES)[number];

export const ctReturnMachine = defineMachine<CtReturnStatus>({
  states: CT_RETURN_STATES,
  transitions: {
    draft: ["computed", "void"],
    computed: ["reviewed", "void"],
    reviewed: ["computed", "filed"],
    // filed -> reviewed is "mark not filed" (unfileCtReturn): audited, with a reason.
    filed: ["paid", "amended", "reviewed"],
    paid: ["amended"],
  },
});

/** Statuses whose figures may still change. */
export const CT_EDITABLE_STATUSES: readonly CtReturnStatus[] = ["draft", "computed"];

export const CT_PROVISION_SOURCE = "corporate_tax";
/** Year-end current-tax accrual posted before filing (A4, M2). */
export const CT_ACCRUAL_SOURCE = "corporate_tax_accrual";

export function assertEditable(ctReturn: Pick<CorporateTaxReturn, "status" | "id">): void {
  if (!(CT_EDITABLE_STATUSES as readonly string[]).includes(ctReturn.status)) {
    throw new DomainError(
      "CT_RETURN_IMMUTABLE",
      409,
      { status: ctReturn.status },
      ctReturn.status === "reviewed"
        ? "This return has been reviewed. Send it back to computed before editing."
        : `A ${ctReturn.status} return cannot be changed. Amend it to create a new version.`
    );
  }
}

/** Rows of a drizzle `tx.execute` result (node-postgres and PGlite shapes differ). */
function execRows(res: unknown): Array<Record<string, unknown>> {
  return Array.isArray(res) ? res : ((res as { rows?: Array<Record<string, unknown>> }).rows ?? []);
}

function snapshot(r: CorporateTaxReturn) {
  return {
    status: r.status,
    taxableIncome: r.taxableIncome,
    taxPayable: r.taxPayable,
    filedAt: r.filedAt,
    filedBy: r.filedBy,
    reviewedBy: r.reviewedBy,
    provisionEntryId: r.provisionEntryId,
    accrualEntryId: r.accrualEntryId ?? null,
    accruedTax: r.accruedTax ?? 0,
  };
}

async function audit(
  action: string,
  userId: string,
  before: CorporateTaxReturn | null,
  after: CorporateTaxReturn,
  req?: Request,
  extra?: Record<string, unknown>,
  tx?: LedgerTx
): Promise<void> {
  await recordAudit({
    tx,
    // In a transaction the audit row is evidence of the change: a failed insert rolls it back.
    required: tx !== undefined,
    userId,
    companyId: after.companyId,
    action: `corporate_tax_return.${action}`,
    entityType: "corporate_tax_return",
    entityId: after.id,
    before: before ? snapshot(before) : null,
    after: snapshot(after),
    req,
    extra,
  });
}

export async function auditCtReturn(
  action: string,
  userId: string,
  before: CorporateTaxReturn | null,
  after: CorporateTaxReturn,
  req?: Request,
  extra?: Record<string, unknown>
): Promise<void> {
  await audit(action, userId, before, after, req, extra);
}

/**
 * Conditional update: only applies while the row is still in one of `from`.
 * Returns the updated row or throws 409 when it lost a race / wrong state.
 * With `tx` the caller must have scoped the row already: the pre-check is skipped, so a missing id
 * or another company's id also answers 409 CT_RETURN_CONFLICT (not 404).
 */
export async function updateIfStatus(
  id: string,
  companyId: string,
  from: readonly string[],
  data: Partial<CorporateTaxReturn>,
  tx?: LedgerTx
): Promise<CorporateTaxReturn> {
  // Inside a transaction (T-148) the conditional UPDATE below is the only check: it takes the row
  // lock, and 0 rows means the row is gone or no longer in `from` (409 CT_RETURN_CONFLICT).
  if (!tx) {
    const current = await storage.getCorporateTaxReturn(id);
    if (!current || current.companyId !== companyId) {
      throw new DomainError("CT_RETURN_NOT_FOUND", 404);
    }
    if (!from.includes(current.status)) {
      throw new DomainError("CT_RETURN_IMMUTABLE", 409, { status: current.status });
    }
  }
  const columns: Record<string, string> = {
    status: "status",
    totalRevenue: "total_revenue",
    totalExpenses: "total_expenses",
    totalDeductions: "total_deductions",
    taxableIncome: "taxable_income",
    taxPayable: "tax_payable",
    exemptionThreshold: "exemption_threshold",
    taxRate: "tax_rate",
    lossBroughtForward: "loss_brought_forward",
    lossCarriedForward: "loss_carried_forward",
    interestCarriedForward: "interest_carried_forward",
    smallBusinessRelief: "small_business_relief",
    relatedPartyNotes: "related_party_notes",
    notes: "notes",
    workpaper: "workpaper",
    taxPeriodStart: "tax_period_start",
    taxPeriodEnd: "tax_period_end",
    preparedBy: "prepared_by",
    computedAt: "computed_at",
    reviewedBy: "reviewed_by",
    reviewedAt: "reviewed_at",
    filedAt: "filed_at",
    filedBy: "filed_by",
    filingReference: "filing_reference",
    supersededById: "superseded_by_id",
    provisionEntryId: "provision_entry_id",
    provisionReversalEntryId: "provision_reversal_entry_id",
    accrualEntryId: "accrual_entry_id",
    accruedTax: "accrued_tax",
  };
  if (tx) {
    const sets: SQL[] = [];
    for (const [key, value] of Object.entries(data)) {
      const col = columns[key];
      if (!col || value === undefined) continue;
      const bound =
        key === "workpaper"
          ? sql`${JSON.stringify(value)}::jsonb`
          : value instanceof Date
            ? sql`${value.toISOString()}`
            : sql`${value}`;
      sets.push(sql`${sql.raw(col)} = ${bound}`);
    }
    sets.push(sql`updated_at = now()`);
    const res = await tx.execute(
      sql`UPDATE corporate_tax_returns SET ${sql.join(sets, sql`, `)}
           WHERE id = ${id} AND company_id = ${companyId}
             AND status IN (${sql.join(
               from.map((s) => sql`${s}`),
               sql`, `
             )})
           RETURNING id`
    );
    if (execRows(res).length === 0) {
      throw new DomainError("CT_RETURN_CONFLICT", 409, undefined, "The return changed; reload it");
    }
    const [fresh] = await tx
      .select()
      .from(corporateTaxReturns)
      .where(eq(corporateTaxReturns.id, id));
    return fresh;
  }
  const sets: string[] = [];
  const values: unknown[] = [id, companyId, from as unknown as string[]];
  for (const [key, value] of Object.entries(data)) {
    const col = columns[key];
    if (!col || value === undefined) continue;
    values.push(key === "workpaper" ? JSON.stringify(value) : value);
    sets.push(`${col} = $${values.length}${key === "workpaper" ? "::jsonb" : ""}`);
  }
  sets.push("updated_at = now()");
  const r = await pool.query(
    `UPDATE corporate_tax_returns SET ${sets.join(", ")}
      WHERE id = $1 AND company_id = $2 AND status = ANY($3::text[])
      RETURNING id`,
    values
  );
  if (r.rowCount === 0) {
    throw new DomainError("CT_RETURN_CONFLICT", 409, undefined, "The return changed; reload it");
  }
  const updated = await storage.getCorporateTaxReturn(id);
  return updated!;
}

/** Recompute an editable return and persist; status becomes `computed` when asked. */
export async function recomputeAndSave(
  ctReturn: CorporateTaxReturn,
  userId: string,
  overrides: ComputeOverrides & {
    extra?: Partial<CorporateTaxReturn>;
    markComputed?: boolean;
  },
  req?: Request,
  action = "recompute"
) {
  assertEditable(ctReturn);
  const { computation, update } = await computeReturnState(ctReturn, overrides);
  const data: Partial<CorporateTaxReturn> = {
    ...update,
    ...(overrides.extra ?? {}),
    preparedBy: userId,
    computedAt: new Date(),
  };
  if (overrides.markComputed && ctReturn.status === "draft") data.status = "computed";
  const updated = await updateIfStatus(ctReturn.id, ctReturn.companyId, CT_EDITABLE_STATUSES, data);
  await audit(action, userId, ctReturn, updated, req);
  return { return: updated, computation };
}

export interface TransitionInput {
  to: "computed" | "reviewed" | "filed" | "paid" | "void";
  filingReference?: string;
  /** ISO date the return was filed in EmaraTax (default: today). */
  filedOn?: string;
  postProvision?: boolean;
  note?: string;
}

const toFilsAed = (v: unknown) => Math.round((Number(v) || 0) * 100);

async function ctProvisionAccounts(companyId: string) {
  const accounts = await ensureCtTagAccounts(companyId, [
    "corporate_tax_expense",
    "corporate_tax_payable",
  ]);
  const expense = accounts.get("corporate_tax_expense");
  const payable = accounts.get("corporate_tax_payable");
  if (!expense || !payable) throw new DomainError("CT_PROVISION_ACCOUNTS_MISSING", 500);
  return { expense, payable };
}

/** Dr/Cr lines moving `fils` (signed: + more tax) between tax expense and CT payable. */
type ProvisionKind = "UnderProvision" | "OverProvision" | "Accrual";

function provisionLines(expenseId: string, payableId: string, fils: number, kind: ProvisionKind) {
  const expense = journalLine(`ctExpense${kind}`);
  const payable = journalLine(`ctPayable${kind}`);
  return fils >= 0
    ? [
        { accountId: expenseId, debitFils: fils, ...expense },
        { accountId: payableId, creditFils: fils, ...payable },
      ]
    : [
        { accountId: payableId, debitFils: -fils, ...payable },
        { accountId: expenseId, creditFils: -fils, ...expense },
      ];
}

/**
 * A4 (M2): filing against a year-end accrual posts only the difference. Dated period end while
 * that period is open; once it is locked, on the filing date (prior-period under/over-provision).
 */
async function postProvisionTrueUp(
  ctReturn: CorporateTaxReturn,
  userId: string,
  plan: FilingProvisionPlan,
  req: Request | undefined,
  tx: LedgerTx
): Promise<string | null> {
  const delta = toFilsAed(ctReturn.taxPayable) - toFilsAed(ctReturn.accruedTax);
  if (delta === 0) return null;
  const { expense, payable } = plan.accounts;
  const periodEnd = uaeIsoDate(ctReturn.taxPeriodEnd);
  const date = plan.periodLocked ? plan.filedOn : periodEnd;
  const idempotencyKey = await provisionKey(tx, ctReturn, "trueup");
  const what: ProvisionKind = delta > 0 ? "UnderProvision" : "OverProvision";
  const result = await postJournal(
    {
      companyId: ctReturn.companyId,
      date,
      ...journalMemo("corporateTaxTrueUp", {
        from: uaeIsoDate(ctReturn.taxPeriodStart),
        to: periodEnd,
      }),
      source: CT_PROVISION_SOURCE,
      sourceId: ctReturn.id,
      idempotencyKey,
      status: "posted",
      lines: provisionLines(expense.id, payable.id, delta, what),
    },
    { actorId: userId, req, audit: true, tx }
  );
  return result.entry.id;
}

/** What filing needs from the pool before its transaction opens (account and lock lookups). */
interface FilingProvisionPlan {
  accounts: { expense: { id: string }; payable: { id: string } };
  filedOn: string;
  periodLocked: boolean;
}

/**
 * Idempotency key for this filing's provision (or true-up), chosen inside the filing transaction
 * (T-148). It starts from the number of provisions this return has had reversed and moves up
 * until no journal entry of the company holds the key: postJournal replays any entry holding a
 * key, live or reversed, so a key an earlier scheme used must never be handed out again.
 */
async function provisionKey(
  tx: LedgerTx,
  ctReturn: CorporateTaxReturn,
  kind: "provision" | "trueup"
): Promise<string> {
  const res = await tx.execute(
    sql`SELECT count(*)::int AS n FROM journal_entries
         WHERE company_id = ${ctReturn.companyId} AND source = ${CT_PROVISION_SOURCE}
           AND source_id = ${ctReturn.id} AND entry_kind <> 'reversal'
           AND reversed_by_entry_id IS NOT NULL`
  );
  for (let n = Number(execRows(res)[0]?.n ?? 0); ; n++) {
    const key = `ct-return:${ctReturn.id}:${kind}${n > 0 ? `:refile-${n}` : ""}`;
    const taken = await tx.execute(
      sql`SELECT 1 FROM journal_entries
           WHERE company_id = ${ctReturn.companyId} AND idempotency_key = ${key} LIMIT 1`
    );
    if (execRows(taken).length === 0) return key;
  }
}

/**
 * A4 (M2, IAS 12.12): accrue the computed current tax at the reporting date, before filing.
 * Dr corporate tax expense / Cr corporate tax payable, dated period end. Re-accruing after the
 * figures changed reverses the previous accrual and posts the new amount; an unchanged amount is
 * a no-op. Filing later posts only the true-up.
 */
export async function accrueCtReturn(
  ctReturn: CorporateTaxReturn,
  userId: string,
  req?: Request
): Promise<{ return: CorporateTaxReturn; changed: boolean; entryId: string | null }> {
  if (!["computed", "reviewed"].includes(ctReturn.status)) {
    throw new DomainError(
      "CT_ACCRUAL_NOT_ALLOWED",
      409,
      { status: ctReturn.status },
      ctReturn.status === "draft"
        ? "Compute the return before accruing the tax"
        : "A filed return is settled by its filing; amend it to change the tax"
    );
  }
  await assertCtFunctionalCurrencyAed(ctReturn.companyId);
  const taxFils = toFilsAed(ctReturn.taxPayable);
  const accruedFils = toFilsAed(ctReturn.accruedTax);
  if (taxFils === accruedFils && (taxFils === 0 || ctReturn.accrualEntryId)) {
    return { return: ctReturn, changed: false, entryId: ctReturn.accrualEntryId ?? null };
  }
  const periodEnd = uaeIsoDate(ctReturn.taxPeriodEnd);
  await assertPeriodNotLocked(ctReturn.companyId, periodEnd);
  // Account lookups use the pool: do them before the transaction opens.
  const accounts = taxFils > 0 ? await ctProvisionAccounts(ctReturn.companyId) : null;
  const loadedAccrualId = ctReturn.accrualEntryId ?? null;
  const conflict = () =>
    new DomainError("CT_RETURN_CONFLICT", 409, undefined, "The return changed; reload it");

  // T-142: the reversal of the old accrual, the new posting, the accrual_entry_id update and the
  // audit row are one transaction. The claim below is conditional on the state the caller loaded
  // and holds the row lock, so a concurrent void or accrue answers 409 before anything is
  // reversed or posted.
  const { updated, entryId } = await withLedgerTx(async (tx) => {
    const claim = await tx.execute(
      sql`UPDATE corporate_tax_returns SET updated_at = now()
           WHERE id = ${ctReturn.id} AND company_id = ${ctReturn.companyId}
             AND status IN ('computed', 'reviewed')
             AND accrual_entry_id IS NOT DISTINCT FROM ${loadedAccrualId}::uuid
             AND round(tax_payable::numeric * 100) = ${taxFils}
           RETURNING id`
    );
    // Also a conflict when a recompute committed since the load: never post a stale amount.
    if (execRows(claim).length === 0) throw conflict();
    let reversalId: string | null = null;
    if (loadedAccrualId) {
      const rev = await reverseEntry(
        loadedAccrualId,
        { date: periodEnd, reason: "Corporate tax accrual replaced after recomputation" },
        { actorId: userId, req, companyId: ctReturn.companyId, tx }
      );
      reversalId = rev.reversal.id;
    }
    let entryId: string | null = null;
    if (accounts) {
      const seq = await tx.execute(
        sql`SELECT count(*)::int AS n FROM journal_entries
             WHERE company_id = ${ctReturn.companyId} AND source = ${CT_ACCRUAL_SOURCE}
               AND source_id = ${ctReturn.id}`
      );
      const result = await postJournal(
        {
          companyId: ctReturn.companyId,
          date: periodEnd,
          ...journalMemo("corporateTaxAccrual", {
            from: uaeIsoDate(ctReturn.taxPeriodStart),
            to: periodEnd,
          }),
          source: CT_ACCRUAL_SOURCE,
          sourceId: ctReturn.id,
          idempotencyKey: `ct-return:${ctReturn.id}:accrual:${Number(execRows(seq)[0]?.n ?? 0) + 1}`,
          status: "posted",
          lines: provisionLines(accounts.expense.id, accounts.payable.id, taxFils, "Accrual"),
        },
        { actorId: userId, req, audit: true, tx }
      );
      entryId = result.entry.id;
    }
    const upd = await tx.execute(
      sql`UPDATE corporate_tax_returns
             SET accrual_entry_id = ${entryId}::uuid, accrued_tax = ${(taxFils / 100).toFixed(2)},
                 updated_at = now()
           WHERE id = ${ctReturn.id} AND company_id = ${ctReturn.companyId}
             AND status IN ('computed', 'reviewed')
             AND accrual_entry_id IS NOT DISTINCT FROM ${loadedAccrualId}::uuid
           RETURNING id`
    );
    if (execRows(upd).length === 0) throw conflict();
    const [fresh] = await tx
      .select()
      .from(corporateTaxReturns)
      .where(eq(corporateTaxReturns.id, ctReturn.id));
    await audit(
      "accrued",
      userId,
      ctReturn,
      fresh,
      req,
      { accrualEntryId: entryId, replacedAccrualReversalId: reversalId },
      tx
    );
    return { updated: fresh, entryId };
  });
  return { return: updated, changed: true, entryId };
}

async function postProvision(
  ctReturn: CorporateTaxReturn,
  userId: string,
  plan: FilingProvisionPlan,
  req: Request | undefined,
  tx: LedgerTx
): Promise<string | null> {
  const fils = Math.round((Number(ctReturn.taxPayable) || 0) * 100);
  if (fils <= 0) return null;
  const { expense, payable } = plan.accounts;
  const periodEnd = uaeIsoDate(ctReturn.taxPeriodEnd);
  // A return marked not filed had its provision reversed; re-filing posts a fresh one.
  const idempotencyKey = await provisionKey(tx, ctReturn, "provision");
  const result = await postJournal(
    {
      companyId: ctReturn.companyId,
      date: periodEnd,
      ...journalMemo("corporateTaxProvision", {
        from: uaeIsoDate(ctReturn.taxPeriodStart),
        to: periodEnd,
      }),
      source: CT_PROVISION_SOURCE,
      sourceId: ctReturn.id,
      idempotencyKey,
      status: "posted",
      lines: [
        { accountId: expense.id, debitFils: fils, ...journalLine("ctExpense") },
        { accountId: payable.id, creditFils: fils, ...journalLine("ctPayable") },
      ],
    },
    { actorId: userId, req, audit: true, tx }
  );
  return result.entry.id;
}

/** Apply a lifecycle transition. Permission checks happen in the route. */
export async function transitionCtReturn(
  ctReturn: CorporateTaxReturn,
  input: TransitionInput,
  userId: string,
  req?: Request
): Promise<CorporateTaxReturn> {
  assertTransition(ctReturnMachine, ctReturn.status, input.to);
  const from = [ctReturn.status];
  let updated: CorporateTaxReturn;
  let audited = false;
  const extra: Record<string, unknown> = {};
  switch (input.to) {
    case "computed": {
      if (ctReturn.status === "draft") {
        return (await recomputeAndSave(ctReturn, userId, { markComputed: true }, req, "computed"))
          .return;
      }
      // reviewed -> computed: send back for changes; the review is cleared.
      updated = await updateIfStatus(ctReturn.id, ctReturn.companyId, from, {
        status: "computed",
        reviewedBy: null,
        reviewedAt: null,
      });
      extra.note = input.note ?? null;
      break;
    }
    case "reviewed": {
      // T-406: a return whose figures came from non-AED books cannot be reviewed.
      await assertCtFunctionalCurrencyAed(ctReturn.companyId);
      // filed -> reviewed exists in the machine only for unfileCtReturn (reverses the provision,
      // clears the filing reference, audits a reason). The generic route must not reach it.
      if (ctReturn.status !== "computed") {
        throw new DomainError(
          "CT_RETURN_USE_UNFILE",
          409,
          { status: ctReturn.status },
          "A filed return cannot be moved to reviewed here. Use unfile (mark not filed) with a reason."
        );
      }
      const single = await companyHasSingleMember(ctReturn.companyId);
      assertDifferentActor(ctReturn.preparedBy, userId, { allowSingleOwner: single });
      updated = await updateIfStatus(ctReturn.id, ctReturn.companyId, from, {
        status: "reviewed",
        reviewedBy: userId,
        reviewedAt: new Date(),
      });
      extra.selfReviewed = ctReturn.preparedBy === userId;
      break;
    }
    case "filed": {
      // T-406: legacy non-AED returns hold a stored taxPayable produced without conversion;
      // filing (and its provision posting) is refused. Void, paid and unfile stay open.
      await assertCtFunctionalCurrencyAed(ctReturn.companyId);
      const reference = (input.filingReference ?? "").trim();
      if (reference.length < 3) {
        throw new DomainError(
          "CT_FILING_REFERENCE_REQUIRED",
          422,
          undefined,
          "Enter the EmaraTax filing reference"
        );
      }
      // T-288: a return is filed only after its tax period has ended (as VAT: PERIOD_IN_FUTURE and
      // validateFilingDate). Checked before the lock check, the claim and any provision posting.
      const periodEndIso = uaeIsoDate(ctReturn.taxPeriodEnd);
      if (periodEndIso >= uaeToday()) {
        throw new DomainError(
          "CT_PERIOD_NOT_ENDED",
          422,
          { periodEnd: periodEndIso },
          `This tax period has not ended yet (it ends ${periodEndIso}). Mark the return as filed after the period ends.`
        );
      }
      if (input.filedOn && input.filedOn <= periodEndIso) {
        throw new DomainError(
          "CT_FILING_DATE_BEFORE_PERIOD_END",
          422,
          { periodEnd: periodEndIso, fields: { filedOn: ["File after the tax period ends"] } },
          "A corporate tax return is filed after its tax period ends"
        );
      }
      // The provision is a ledger posting dated period end: check the period lock BEFORE the
      // status changes, so a locked period never leaves a return "filed" without its provision.
      // A soft lock passes with an audited X-Period-Lock-Reason. With a year-end accrual (A4)
      // only the true-up posts, on the filing date when the period is locked.
      const hasAccrual = !!ctReturn.accrualEntryId || toFilsAed(ctReturn.accruedTax) !== 0;
      const filedOn = input.filedOn ?? uaeToday();
      if (!hasAccrual && input.postProvision && (Number(ctReturn.taxPayable) || 0) > 0) {
        await assertPeriodNotLocked(ctReturn.companyId, uaeIsoDate(ctReturn.taxPeriodEnd));
      }
      // Pool lookups (account tags, period lock) happen before the transaction opens.
      const plan: FilingProvisionPlan | null =
        input.postProvision &&
        (hasAccrual
          ? toFilsAed(ctReturn.taxPayable) !== toFilsAed(ctReturn.accruedTax)
          : toFilsAed(ctReturn.taxPayable) > 0)
          ? {
              accounts: await ctProvisionAccounts(ctReturn.companyId),
              filedOn,
              periodLocked: hasAccrual
                ? await isPeriodLocked(ctReturn.companyId, uaeIsoDate(ctReturn.taxPeriodEnd))
                : false,
            }
          : null;
      // T-148: the status change, the provision posting, provision_entry_id and the audit row are
      // one transaction. The claim holds the row lock and is conditional on the loaded status, so
      // a stale filing answers 409 before anything is posted.
      updated = await withLedgerTx(async (tx) => {
        let row = await updateIfStatus(
          ctReturn.id,
          ctReturn.companyId,
          from,
          {
            status: "filed",
            filedAt: input.filedOn ? new Date(`${input.filedOn}T00:00:00.000Z`) : new Date(),
            filedBy: userId,
            filingReference: reference,
          },
          tx
        );
        // The plan and hasAccrual come from the loaded row: an accrue or recompute that landed
        // since (they keep the status) makes them stale, so refuse before posting (as T-142).
        if (
          (row.accrualEntryId ?? null) !== (ctReturn.accrualEntryId ?? null) ||
          toFilsAed(row.accruedTax) !== toFilsAed(ctReturn.accruedTax) ||
          toFilsAed(row.taxPayable) !== toFilsAed(ctReturn.taxPayable)
        ) {
          throw new DomainError(
            "CT_RETURN_CONFLICT",
            409,
            undefined,
            "The return changed; reload it"
          );
        }
        if (plan) {
          const entryId = hasAccrual
            ? await postProvisionTrueUp(row, userId, plan, req, tx)
            : await postProvision(row, userId, plan, req, tx);
          if (entryId) {
            row = await updateIfStatus(
              row.id,
              row.companyId,
              ["filed"],
              { provisionEntryId: entryId },
              tx
            );
            extra.provisionEntryId = entryId;
          }
        }
        extra.manualFiling = "Recorded as filed in EmaraTax by the user; Ticked does not submit.";
        await audit("filed", userId, ctReturn, row, req, extra, tx);
        return row;
      });
      audited = true;
      break;
    }
    case "paid": {
      updated = await updateIfStatus(ctReturn.id, ctReturn.companyId, from, { status: input.to });
      break;
    }
    case "void": {
      // A voided return no longer supports its year-end accrual (A4). The status change and the
      // reversal are one transaction: a failed reversal (locked period) leaves the return as it was.
      // The audit row joins that transaction (T-142), so it cannot outlive a rolled-back void.
      updated = await withLedgerTx(async (tx) => {
        const res = await tx.execute(
          sql`UPDATE corporate_tax_returns SET status = 'void', updated_at = now()
               WHERE id = ${ctReturn.id} AND company_id = ${ctReturn.companyId}
                 AND status = ${ctReturn.status}
                 AND accrual_entry_id IS NOT DISTINCT FROM ${ctReturn.accrualEntryId ?? null}::uuid
               RETURNING id`
        );
        if (execRows(res).length === 0) {
          throw new DomainError(
            "CT_RETURN_CONFLICT",
            409,
            undefined,
            "The return changed; reload it"
          );
        }
        if (ctReturn.accrualEntryId) {
          try {
            const rev = await reverseEntry(
              ctReturn.accrualEntryId,
              { reason: "Corporate tax return voided" },
              { actorId: userId, req, companyId: ctReturn.companyId, tx }
            );
            extra.accrualReversalEntryId = rev.reversal.id;
          } catch (err) {
            // Thrown by the app-level check before any SQL, so the transaction stays usable.
            if ((err as { code?: string }).code !== "ALREADY_REVERSED") throw err;
          }
        }
        const [fresh] = await tx
          .select()
          .from(corporateTaxReturns)
          .where(eq(corporateTaxReturns.id, ctReturn.id));
        await audit("void", userId, ctReturn, fresh, req, extra, tx);
        return fresh;
      });
      audited = true;
      break;
    }
    default:
      throw new DomainError("INVALID_TRANSITION", 409);
  }
  if (!audited) await audit(input.to, userId, ctReturn, updated, req, extra);
  return updated;
}

/**
 * X4 (J3): "mark not filed" — undo a mistaken "record as filed" (filed, not yet paid).
 * The return goes back to `reviewed`, the filing reference/date are cleared, any CT
 * provision posted at filing is reversed, and the reason is audited.
 */
export async function unfileCtReturn(
  ctReturn: CorporateTaxReturn,
  userId: string,
  reason: string,
  req?: Request
): Promise<CorporateTaxReturn> {
  if (ctReturn.status !== "filed") {
    throw new DomainError(
      "CT_RETURN_NOT_FILED",
      409,
      { status: ctReturn.status },
      "Only a filed (unpaid) return can be marked as not filed; amend paid returns instead"
    );
  }
  assertTransition(ctReturnMachine, ctReturn.status, "reviewed");
  // T-148: the status change, the reversal and the audit row are one transaction. The claim goes
  // first: it takes the row lock and answers 409 to a stale caller before anything is reversed.
  return withLedgerTx(async (tx) => {
    const updated = await updateIfStatus(
      ctReturn.id,
      ctReturn.companyId,
      ["filed"],
      {
        status: "reviewed",
        filedAt: null,
        filedBy: null,
        filingReference: null,
        provisionEntryId: null,
      },
      tx
    );
    // Reverse whatever live provision this return has, not only the one the caller loaded.
    const reversals = await reverseBySource(
      ctReturn.companyId,
      CT_PROVISION_SOURCE,
      ctReturn.id,
      { reason: `Corporate tax return marked not filed: ${reason}` },
      { actorId: userId, req, companyId: ctReturn.companyId, tx }
    );
    const reversalId = reversals[0]?.reversal.id ?? null;
    await audit(
      "unfiled",
      userId,
      ctReturn,
      updated,
      req,
      {
        reason,
        previousFilingReference: ctReturn.filingReference ?? null,
        provisionReversalEntryId: reversalId,
      },
      tx
    );
    return updated;
  });
}

/**
 * Amend a filed (or paid) return by copy: the original becomes `amended`
 * (immutable, superseded_by_id set) and its CT provision is reversed; the new
 * draft references it and is recomputed.
 */
export async function amendCtReturn(
  original: CorporateTaxReturn,
  userId: string,
  reason: string,
  req?: Request
): Promise<{
  original: CorporateTaxReturn;
  amendment: CorporateTaxReturn;
  recomputePending?: boolean;
}> {
  assertTransition(ctReturnMachine, original.status, "amended");
  // T-406: refuse before the claim and reversal commit (the later recompute failure is swallowed).
  await assertCtFunctionalCurrencyAed(original.companyId);
  // T-148: the claim on the original, the copy, the reversal and both audit rows are one
  // transaction. The claim goes first (row lock, 409 for a stale caller). The recompute of the new
  // draft reads through the pool, so it runs after the commit.
  const created = await withLedgerTx(async (tx) => {
    await updateIfStatus(
      original.id,
      original.companyId,
      ["filed", "paid"],
      { status: "amended" },
      tx
    );
    const copy = await tx.execute(
      sql`INSERT INTO corporate_tax_returns
       (company_id, tax_period_start, tax_period_end, total_revenue, total_expenses,
        total_deductions, taxable_income, exemption_threshold, tax_rate, tax_payable,
        loss_brought_forward, loss_carried_forward, small_business_relief, related_party_notes,
        status, workpaper, notes, prepared_by, amends_return_id, amendment_number,
        interest_carried_forward, accrual_entry_id, accrued_tax)
     SELECT company_id, tax_period_start, tax_period_end, total_revenue, total_expenses,
            total_deductions, taxable_income, exemption_threshold, tax_rate, tax_payable,
            loss_brought_forward, loss_carried_forward, small_business_relief, related_party_notes,
            'draft', workpaper, notes, ${userId}, id, amendment_number + 1, interest_carried_forward,
            accrual_entry_id, accrued_tax
       FROM corporate_tax_returns WHERE id = ${original.id} AND company_id = ${original.companyId}
     RETURNING id`
    );
    const amendmentId = execRows(copy)[0]?.id as string | undefined;
    if (!amendmentId) throw new DomainError("CT_RETURN_NOT_FOUND", 404);

    const reversals = await reverseBySource(
      original.companyId,
      CT_PROVISION_SOURCE,
      original.id,
      { reason: `Amended corporate tax return: ${reason}` },
      { actorId: userId, req, companyId: original.companyId, tx }
    );
    const reversalId = reversals[0]?.reversal.id ?? null;
    const amendedOriginal = await updateIfStatus(
      original.id,
      original.companyId,
      ["amended"],
      {
        supersededById: amendmentId,
        ...(reversalId ? { provisionReversalEntryId: reversalId } : {}),
      },
      tx
    );
    const [draft] = await tx
      .select()
      .from(corporateTaxReturns)
      .where(eq(corporateTaxReturns.id, amendmentId));
    await audit(
      "amended",
      userId,
      original,
      amendedOriginal,
      req,
      { reason, amendmentId, provisionReversalEntryId: reversalId },
      tx
    );
    await audit(
      "created_amendment",
      userId,
      null,
      draft,
      req,
      { reason, amendsReturnId: original.id },
      tx
    );
    return { amendedOriginal, amendmentId, draft };
  });
  // The draft row comes from the transaction above: no pool read after the commit, so nothing
  // outside the try below can fail once the amend is committed.
  const { draft } = created;
  try {
    const amendment = (await recomputeAndSave(draft, userId, {}, req, "amendment_recompute"))
      .return;
    return { original: created.amendedOriginal, amendment };
  } catch (err) {
    // T-160: the amend is committed (a retry would get 409), so a failed recompute of the new
    // draft never turns the response into an error: answer with recomputePending and let the user
    // recompute. The try covers only this post-commit step; anything thrown earlier propagates.
    // An expected domain failure (locked period, missing tag account) is only logged; anything
    // else is a bug or an outage and goes to error reporting too.
    if (!(err instanceof DomainError)) {
      captureException(err, { route: "corporate-tax.amend-recompute" });
    }
    console.error(
      "[corporate-tax] amendment recompute failed",
      { amendmentId: created.amendmentId, companyId: original.companyId },
      err
    );
    return { original: created.amendedOriginal, amendment: draft, recomputePending: true };
  }
}
