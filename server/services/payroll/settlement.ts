/**
 * End-of-service final settlement (R09-17).
 *
 * Computes gratuity (21/30-day tiers, unpaid leave excluded from service,
 * capped — see legal-params), notice pay in lieu, leave encashment, other
 * additions and deductions, then posts ONE balanced entry through the kernel:
 *
 *   Dr 2036 Gratuity Provision      provision accrued for the employee
 *   Dr 5028 Gratuity Expense        gratuity above the provision
 *     (Cr 5028 when the provision exceeds the gratuity: release)
 *   Dr 5020 Salaries & Wages        notice pay + leave encashment + additions
 *     Cr 2034 Deductions Payable    deductions
 *     Cr 2030 Salaries Payable      net settlement (or Cr the bank account
 *                                   when the payment is recorded immediately)
 *
 * The employee is marked terminated in the same transaction.
 */
import { journalLine, journalMemo } from "@shared/journal-memo";
import type { Request } from "express";
import { DomainError } from "../../errors";
import { emitDomainEventInTx } from "../../platform/event-outbox";
import { recordAudit } from "../audit.service";
import {
  postJournal,
  reverseEntry,
  withLedgerTx,
  type LedgerTx,
  type PostJournalLineInput,
} from "../../ledger";
import { fromFils, toFils } from "../../../shared/money";
import { convert } from "../fx/rates";
import { addDays, calculateSettlement, isoDay, utcDate, type SettlementResult } from "./calc";
import {
  assertPaymentAccount,
  loadPayrollSettings,
  payrollAccounts,
  requireAccount,
} from "./context";
import { leaveBalances, unpaidLeaveDaysBetween } from "./leave";
import { dayOf, fils, q, q1, type Row } from "./sql";

export interface SettlementRequest {
  employeeId: string;
  terminationDate: string;
  reason: string;
  noticeDaysInLieu: number;
  leaveEncashmentDays?: number;
  otherAdditions: string;
  deductions: string;
  paymentAccountId?: string;
}

export interface SettlementFx {
  currency: string;
  baseCurrency: string;
  rate: string;
  rateDate: string;
  stale: boolean;
  ageDays: number;
  warning: string | null;
}

interface Prepared {
  employee: Row & { id: string; full_name: string; nationality: string | null };
  result: SettlementResult;
  unpaidLeaveDays: number;
  leaveEncashmentDays: number;
  provisionFils: number;
  /** The salary conversion used (null for a base-currency salary), with its stale warning. */
  fx: SettlementFx | null;
}

/** Every read uses `tx` when given (the PGlite pool is 1: a pool read inside a tx deadlocks). */
async function prepare(
  companyId: string,
  body: SettlementRequest,
  tx?: LedgerTx
): Promise<Prepared> {
  const employee = await q1<Prepared["employee"]>(
    `SELECT * FROM employees WHERE id = $1 AND company_id = $2`,
    [body.employeeId, companyId],
    tx
  );
  if (!employee) throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
  const join = dayOf(employee.join_date);
  if (!join) {
    throw new DomainError(
      "JOIN_DATE_REQUIRED",
      422,
      undefined,
      "Set the employee's join date first"
    );
  }
  if (body.terminationDate < join) {
    throw new DomainError(
      "TERMINATION_BEFORE_JOIN",
      400,
      undefined,
      "Termination date cannot be before the join date"
    );
  }
  const settings = await loadPayrollSettings(companyId, tx);
  const unpaidLeaveDays = await unpaidLeaveDaysBetween(
    companyId,
    employee.id,
    join,
    body.terminationDate,
    tx
  );
  let leaveEncashmentDays = body.leaveEncashmentDays;
  if (leaveEncashmentDays === undefined) {
    const balances = await leaveBalances(companyId, employee.id, body.terminationDate, tx);
    leaveEncashmentDays = Math.max(0, balances.find((b) => b.code === "annual")?.balanceDays ?? 0);
  }
  const provision = await q1<{ total: string }>(
    `SELECT COALESCE(SUM(pi.gratuity_accrual), 0)::text AS total
       FROM payroll_items pi JOIN payroll_runs pr ON pr.id = pi.payroll_run_id
      WHERE pr.company_id = $1 AND pi.employee_id = $2 AND pr.status IN ('approved', 'paid')`,
    [companyId, employee.id],
    tx
  );
  // Runs' accruals plus any provision booked before go-live (X4: opening balance in 2036).
  const provisionFils = fils(provision?.total) + fils(employee.opening_gratuity_provision ?? 0);
  // T-1067: the provision and every journal amount are base currency (AED), so a foreign-currency
  // salary is converted at the termination date, as the monthly run does (fx.convert, tenant rates).
  const company = await q1<{ base_currency: string | null }>(
    `SELECT base_currency FROM companies WHERE id = $1`,
    [companyId],
    tx
  );
  const baseCurrency = (company?.base_currency || "AED").toUpperCase();
  const salaryCurrency = String(employee.salary_currency || baseCurrency).toUpperCase();
  const wageFils = [
    fils(employee.basic_salary),
    fils(employee.housing_allowance),
    fils(employee.transport_allowance),
    fils(employee.other_allowance),
  ];
  let fx: SettlementFx | null = null;
  if (salaryCurrency !== baseCurrency) {
    for (let i = 0; i < wageFils.length; i++) {
      if (wageFils[i] === 0) continue;
      const r = await convert(
        companyId,
        wageFils[i],
        salaryCurrency,
        baseCurrency,
        body.terminationDate,
        { tx }
      );
      wageFils[i] = r.convertedFils;
      fx = {
        currency: salaryCurrency,
        baseCurrency,
        rate: r.rateText,
        rateDate: r.date,
        stale: r.stale,
        ageDays: r.ageDays,
        warning: r.warning ?? null,
      };
    }
  }
  const result = calculateSettlement(
    {
      basicFils: wageFils[0],
      housingFils: wageFils[1],
      transportFils: wageFils[2],
      otherFils: wageFils[3],
      joinDate: utcDate(join),
      terminationDate: utcDate(body.terminationDate),
      nationality: employee.nationality,
      unpaidLeaveDays,
      noticeDaysInLieu: body.noticeDaysInLieu,
      leaveEncashmentDays,
      otherAdditionsFils: toFils(body.otherAdditions),
      deductionsFils: toFils(body.deductions),
      provisionFils,
    },
    settings.params
  );
  return { employee, result, unpaidLeaveDays, leaveEncashmentDays, provisionFils, fx };
}

export function describeSettlement(p: Prepared) {
  const r = p.result;
  return {
    employeeId: p.employee.id,
    employeeName: p.employee.full_name,
    serviceDays: r.gratuity.serviceDays,
    completedYears: r.gratuity.completedYears,
    trailingDays: r.gratuity.trailingDays,
    unpaidLeaveDays: p.unpaidLeaveDays,
    gratuityEligible: r.gratuity.eligible,
    gratuityReason: r.gratuity.reason,
    gratuity: fromFils(r.gratuityFils),
    gratuityUncapped: fromFils(r.gratuity.uncappedFils),
    gratuityCap: r.gratuity.capFils === null ? null : fromFils(r.gratuity.capFils),
    isCapped: r.gratuity.isCapped,
    provisionAccrued: fromFils(p.provisionFils),
    noticePay: fromFils(r.noticePayFils),
    leaveEncashmentDays: p.leaveEncashmentDays,
    leaveEncashment: fromFils(r.leaveEncashmentFils),
    otherAdditions: fromFils(r.otherAdditionsFils),
    deductions: fromFils(r.deductionsFils),
    net: fromFils(r.netFils),
    // T-1067: the rate used to convert a foreign-currency salary, shown and kept in the breakdown.
    fx: p.fx,
  };
}

/** Preview without posting. */
export async function previewSettlement(companyId: string, body: SettlementRequest) {
  return describeSettlement(await prepare(companyId, body));
}

export function settlementLines(
  p: Prepared,
  accounts: Awaited<ReturnType<typeof payrollAccounts>>,
  creditAccountId: string
): PostJournalLineInput[] {
  const r = p.result;
  const who = p.employee.full_name;
  const lines: PostJournalLineInput[] = [];
  const provision = Math.max(0, p.provisionFils);
  if (provision > 0) {
    lines.push({
      accountId: requireAccount(accounts, "gratuityProvision"),
      controlLeg: "payroll",
      debitFils: provision,
      ...journalLine("settlementProvisionCleared", { party: who }),
    });
  }
  if (r.gratuityExpenseFils > 0) {
    lines.push({
      accountId: requireAccount(accounts, "gratuityExpense"),
      debitFils: r.gratuityExpenseFils,
      ...journalLine("settlementGratuityAbove", { party: who }),
    });
  } else if (r.gratuityExpenseFils < 0) {
    lines.push({
      accountId: requireAccount(accounts, "gratuityExpense"),
      creditFils: -r.gratuityExpenseFils,
      ...journalLine("settlementProvisionReleased", { party: who }),
    });
  }
  const wages = r.noticePayFils + r.leaveEncashmentFils + r.otherAdditionsFils;
  if (wages > 0) {
    lines.push({
      accountId: requireAccount(accounts, "salariesExpense"),
      debitFils: wages,
      ...journalLine("settlementNoticeLeave", { party: who }),
    });
  }
  if (r.deductionsFils > 0) {
    lines.push({
      accountId: requireAccount(accounts, "deductionsPayable"),
      controlLeg: "payroll",
      creditFils: r.deductionsFils,
      ...journalLine("settlementDeductions", { party: who }),
    });
  }
  if (r.netFils > 0) {
    lines.push({
      accountId: creditAccountId,
      creditFils: r.netFils,
      ...(creditAccountId === accounts.salariesPayable ? { controlLeg: "payroll" as const } : {}),
      ...journalLine("settlementPayable", { party: who }),
    });
  }
  return lines;
}

export async function postSettlement(
  companyId: string,
  actorId: string,
  body: SettlementRequest,
  req?: Request
) {
  return withLedgerTx(async (tx) => {
    await q(`SELECT pg_advisory_xact_lock(hashtext('payroll-run:' || $1::text))`, [companyId], tx);
    // T-599c: the provision (approved/paid runs' accruals) is read under the payroll lock, so an
    // approval or unapproval cannot change it between the read and the posting.
    const p = await prepare(companyId, body, tx);
    if (p.result.netFils < 0) {
      throw new DomainError(
        "NEGATIVE_SETTLEMENT",
        422,
        { net: fromFils(p.result.netFils) },
        "Deductions exceed the settlement amount"
      );
    }
    const emp = await q1<{
      status: string;
      termination_date: unknown;
      termination_reason: string | null;
    }>(
      `SELECT status, termination_date, termination_reason FROM employees
        WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [p.employee.id, companyId],
      tx
    );
    if (!emp || emp.status === "terminated") {
      throw new DomainError(
        "EMPLOYEE_ALREADY_SETTLED",
        409,
        undefined,
        "This employee is already terminated"
      );
    }
    const existing = await q1(
      `SELECT id FROM payroll_settlements WHERE employee_id = $1 AND status <> 'reversed'`,
      [p.employee.id],
      tx
    );
    if (existing) {
      throw new DomainError(
        "EMPLOYEE_ALREADY_SETTLED",
        409,
        undefined,
        "A settlement already exists"
      );
    }
    const accounts = await payrollAccounts(companyId, tx);
    if (body.paymentAccountId) await assertPaymentAccount(companyId, body.paymentAccountId, tx);
    const creditAccountId = body.paymentAccountId ?? requireAccount(accounts, "salariesPayable");
    const lines = settlementLines(p, accounts, creditAccountId);
    const settlementRow = await q1<{ id: string }>(
      `INSERT INTO payroll_settlements (
         company_id, employee_id, termination_date, reason, service_days, unpaid_leave_days,
         gratuity_amount, gratuity_provision_used, notice_pay, leave_encashment, other_additions,
         deductions, net_amount, breakdown, status, payment_account_id, created_by, created_at)
       VALUES ($1, $2, $3::date, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14::jsonb, $15, $16, $17,
               clock_timestamp())
       RETURNING id`,
      [
        companyId,
        p.employee.id,
        body.terminationDate,
        body.reason,
        p.result.gratuity.serviceDays,
        p.unpaidLeaveDays,
        fromFils(p.result.gratuityFils),
        fromFils(p.result.provisionUsedFils),
        fromFils(p.result.noticePayFils),
        fromFils(p.result.leaveEncashmentFils),
        fromFils(p.result.otherAdditionsFils),
        fromFils(p.result.deductionsFils),
        fromFils(p.result.netFils),
        // T-485: the employee's state before termination, so a reversal can restore it.
        JSON.stringify({
          ...describeSettlement(p),
          priorEmployee: {
            status: emp.status,
            terminationDate: dayOf(emp.termination_date) ?? null,
            terminationReason: emp.termination_reason ?? null,
          },
        }),
        body.paymentAccountId ? "paid" : "posted",
        body.paymentAccountId ?? null,
        actorId,
      ],
      tx
    );
    let journalEntryId: string | null = null;
    if (lines.length > 0) {
      const posted = await postJournal(
        {
          companyId,
          date: body.terminationDate,
          ...journalMemo("eosSettlement", { party: p.employee.full_name }),
          source: "payroll_settlement",
          sourceId: settlementRow!.id,
          status: "posted",
          lines,
        },
        { actorId, tx, req, audit: true }
      );
      journalEntryId = posted.entry.id;
      await q(
        `UPDATE payroll_settlements SET journal_entry_id = $2 WHERE id = $1`,
        [settlementRow!.id, journalEntryId],
        tx
      );
    }
    await q(
      `UPDATE employees SET status = 'terminated', termination_date = $3::date, termination_reason = $4,
              terminated_at = clock_timestamp(), status_changed_at = clock_timestamp()
        WHERE id = $1 AND company_id = $2`,
      [p.employee.id, companyId, body.terminationDate, body.reason],
      tx
    );
    await recordAudit({
      userId: actorId,
      companyId,
      action: "payroll.settlement",
      entityType: "employee",
      entityId: p.employee.id,
      after: { settlementId: settlementRow!.id, journalEntryId, net: fromFils(p.result.netFils) },
      req,
      tx,
    });
    if (!body.paymentAccountId && p.result.netFils > 0) {
      // Decree-Law 33/2021 Art. 53 reading: dues are paid within 14 days of the end of service.
      const dueDate = isoDay(addDays(utcDate(body.terminationDate), 14));
      // F8: durable event, written in the settlement transaction.
      await emitDomainEventInTx(tx, "task.due", {
        companyId,
        entityId: settlementRow!.id,
        actorUserId: actorId,
        dueDate,
      });
    }
    return { id: settlementRow!.id, journalEntryId, ...describeSettlement(p) };
  });
}

/**
 * X4 (J3): pay a posted (unpaid) final settlement later: Dr 2030 Salaries Payable /
 * Cr the chosen cash or bank account, and the settlement becomes `paid`.
 */
export async function paySettlement(
  companyId: string,
  settlementId: string,
  actorId: string,
  body: { paymentAccountId: string; paymentDate: string },
  req?: Request
) {
  return withLedgerTx(async (tx) => {
    const s = await q1<{
      id: string;
      status: string;
      net_amount: string;
      employee_id: string;
      full_name: string;
      termination_date: unknown;
    }>(
      `SELECT s.id, s.status, s.net_amount, s.employee_id, s.termination_date, e.full_name
         FROM payroll_settlements s JOIN employees e ON e.id = s.employee_id
        WHERE s.id = $1 AND s.company_id = $2
        FOR UPDATE OF s`,
      [settlementId, companyId],
      tx
    );
    if (!s) throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
    if (s.status !== "posted") {
      throw new DomainError(
        "SETTLEMENT_NOT_PAYABLE",
        409,
        { status: s.status },
        s.status === "paid" ? "This settlement is already paid" : "This settlement cannot be paid"
      );
    }
    const termination = dayOf(s.termination_date);
    if (termination && body.paymentDate < termination) {
      throw new DomainError(
        "PAYMENT_BEFORE_TERMINATION",
        422,
        undefined,
        "The payment date cannot be before the termination date"
      );
    }
    await assertPaymentAccount(companyId, body.paymentAccountId, tx);
    const accounts = await payrollAccounts(companyId, tx);
    const netFils = fils(s.net_amount);
    let paymentEntryId: string | null = null;
    if (netFils > 0) {
      const posted = await postJournal(
        {
          companyId,
          date: body.paymentDate,
          ...journalMemo("eosSettlementPayment", { party: s.full_name }),
          source: "payroll_settlement_payment",
          sourceId: s.id,
          idempotencyKey: `payroll-settlement:${s.id}:payment`,
          status: "posted",
          lines: [
            {
              accountId: requireAccount(accounts, "salariesPayable"),
              controlLeg: "payroll",
              debitFils: netFils,
              ...journalLine("settlementPaid", { party: s.full_name }),
            },
            {
              accountId: body.paymentAccountId,
              creditFils: netFils,
              ...journalLine("settlementPayment", { party: s.full_name }),
            },
          ],
        },
        { actorId, tx, req, audit: true }
      );
      paymentEntryId = posted.entry.id;
    }
    const updated = await q1(
      `UPDATE payroll_settlements
          SET status = 'paid', payment_account_id = $2, payment_journal_entry_id = $3,
              payment_date = $4::date, paid_at = NOW()
        WHERE id = $1 AND status = 'posted' RETURNING *`,
      [s.id, body.paymentAccountId, paymentEntryId, body.paymentDate],
      tx
    );
    if (!updated) throw new DomainError("SETTLEMENT_CHANGED", 409, undefined, "Reload and retry");
    await recordAudit({
      userId: actorId,
      companyId,
      action: "payroll.settlement_pay",
      entityType: "employee",
      entityId: s.employee_id,
      after: { settlementId: s.id, paymentJournalEntryId: paymentEntryId, net: s.net_amount },
      req,
      tx,
    });
    return updated;
  });
}

/**
 * T-485: reverse a final settlement. A paid settlement has its payment journal reversed first,
 * then the accrual journal; the settlement becomes `reversed` and the employee is reactivated
 * (the employee returns to the status stored in the settlement breakdown at post time, or
 * `active` for older rows). Reversals use the kernel's undated rule (the original date when its
 * period is open, else today); a locked period refuses with the ledger's period error.
 */
export async function reverseSettlement(
  companyId: string,
  settlementId: string,
  actorId: string,
  reason: string,
  req?: Request
) {
  return withLedgerTx(async (tx) => {
    await q(`SELECT pg_advisory_xact_lock(hashtext('payroll-run:' || $1::text))`, [companyId], tx);
    const s = await q1<{
      id: string;
      status: string;
      employee_id: string;
      journal_entry_id: string | null;
      payment_journal_entry_id: string | null;
      breakdown: unknown;
    }>(
      `SELECT id, status, employee_id, journal_entry_id, payment_journal_entry_id, breakdown
         FROM payroll_settlements WHERE id = $1 AND company_id = $2 FOR UPDATE`,
      [settlementId, companyId],
      tx
    );
    if (!s) throw new DomainError("NOT_FOUND", 404, undefined, "Not found");
    if (s.status === "reversed") {
      throw new DomainError(
        "SETTLEMENT_REVERSED",
        409,
        undefined,
        "This settlement has already been reversed"
      );
    }
    // A settlement journal matched to a bank line is released only by unmatching that line.
    const matchedIds = [s.journal_entry_id, s.payment_journal_entry_id].filter(
      (x): x is string => !!x
    );
    if (matchedIds.length > 0) {
      const claims = await q<{ id: string }>(
        `SELECT id FROM bank_transaction_matches
          WHERE company_id = $1 AND status IN ('active', 'pending')
            AND journal_entry_id IN (${matchedIds.map((_, i) => `$${i + 2}`).join(", ")}) LIMIT 1`,
        [companyId, ...matchedIds],
        tx
      );
      if (claims.length > 0) {
        throw new DomainError(
          "SETTLEMENT_BANK_MATCHED",
          409,
          undefined,
          "This settlement is matched to a bank statement line. Unmatch the line first."
        );
      }
    }
    const reverseOne = async (entryId: string) => {
      await reverseEntry(
        entryId,
        { reason: `End-of-service settlement reversed: ${reason}` },
        { actorId, req, companyId, tx, audit: true }
      );
    };
    // Payment first (it clears 2030), then the accrual.
    if (s.status === "paid" && s.payment_journal_entry_id) {
      await reverseOne(s.payment_journal_entry_id);
    }
    if (s.journal_entry_id) await reverseOne(s.journal_entry_id);
    const updated = await q1(
      `UPDATE payroll_settlements SET status = 'reversed', reversed_at = clock_timestamp()
        WHERE id = $1 AND company_id = $2 AND status <> 'reversed' RETURNING *`,
      [s.id, companyId],
      tx
    );
    if (!updated) throw new DomainError("SETTLEMENT_CHANGED", 409, undefined, "Reload and retry");
    const bd = (s.breakdown ?? {}) as {
      priorEmployee?: {
        status?: string;
        terminationDate?: string | null;
        terminationReason?: string | null;
      };
    };
    const prior = bd.priorEmployee;
    await q(
      `UPDATE employees SET status = $3, termination_date = $4::date, termination_reason = $5,
              terminated_at = NULL, status_changed_at = clock_timestamp()
        WHERE id = $1 AND company_id = $2`,
      [
        s.employee_id,
        companyId,
        prior?.status && prior.status !== "terminated" ? prior.status : "active",
        prior?.terminationDate ?? null,
        prior?.terminationReason ?? null,
      ],
      tx
    );
    await recordAudit({
      userId: actorId,
      companyId,
      action: "payroll.settlement_reversed",
      entityType: "employee",
      entityId: s.employee_id,
      before: { settlementId: s.id, status: s.status },
      after: { settlementId: s.id, status: "reversed", reason },
      req,
      tx,
    });
    return updated;
  });
}
