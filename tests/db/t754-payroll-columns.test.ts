/**
 * T-754: payroll tables are raw-SQL only (no Drizzle models in shared/schema), so the "every
 * Drizzle column must be created by a migration" guard in migrations.test.ts cannot see them.
 * This asserts, on the migrated database, that every column the payroll services name in
 * INSERT column lists and UPDATE ... SET clauses (server/services/payroll/*.ts) exists.
 *
 * The list is static on purpose: there are no Drizzle objects to compare against, and parsing
 * the SQL text out of the sources would be a brittle source-inspection test. When a payroll
 * service starts using a new column, add it here and create it in a migration first
 * (docs/database-migrations.md, "Payroll tables").
 */
import { describe, expect, it } from "vitest";
import { sql, useHarness } from "./harness";

useHarness();

const PAYROLL_COLUMNS: Record<string, string[]> = {
  employees: [
    "company_id",
    "employee_number",
    "full_name",
    "full_name_ar",
    "nationality",
    "email",
    "passport_number",
    "passport_expiry",
    "visa_number",
    "visa_expiry",
    "labor_card_number",
    "labor_card_expiry",
    "mol_person_id",
    "emirates_id",
    "emirates_id_expiry",
    "bank_name",
    "bank_account_number",
    "iban",
    "routing_code",
    "department",
    "cost_center_id",
    "designation",
    "contract_type",
    "contract_start",
    "contract_end",
    "notice_period_days",
    "join_date",
    "salary_currency",
    "basic_salary",
    "housing_allowance",
    "transport_allowance",
    "other_allowance",
    "total_salary",
    "opening_gratuity_provision",
    "opening_gratuity_as_of",
    "pension_scheme",
    "status",
    "created_by",
    "termination_date",
    "termination_reason",
    "terminated_at",
    "archived_at",
    "status_changed_at",
  ],
  employee_salary_history: [
    "company_id",
    "employee_id",
    "effective_date",
    "basic_salary",
    "housing_allowance",
    "transport_allowance",
    "other_allowance",
    "salary_currency",
    "reason",
    "changed_by",
  ],
  payroll_runs: [
    "total_expense_reimbursement",
    "total_basic",
    "total_allowances",
    "total_deductions",
    "total_net",
    "total_pension_employee",
    "total_pension_employer",
    "total_gratuity_accrual",
    "total_unpaid_leave_deduction",
    "employee_count",
    "status",
    "calculated_by",
    "calculated_at",
    "sif_file_content",
    "sif_file_name",
    "wps_status",
    "approved_by",
    "approved_at",
    "journal_entry_id",
    "paid_by",
    "paid_at",
    "payment_date",
    "payment_account_id",
    "payment_journal_entry_id",
    "reversed_by",
    "reversed_at",
    "reversal_reason",
    "sif_generated_at",
    "wps_status_notes",
    "wps_status_updated_at",
    "wps_status_updated_by",
  ],
  payroll_items: [
    "payroll_run_id",
    "employee_id",
    "basic_salary",
    "housing_allowance",
    "transport_allowance",
    "other_allowance",
    "overtime",
    "overtime_basis_fils",
    "overtime_manual_fils",
    "deductions",
    "pension_employee",
    "pension_employer",
    "gratuity_accrual",
    "net_salary",
    "unpaid_leave_days",
    "paid_leave_days",
    "unpaid_leave_deduction",
    "salary_currency",
    "exchange_rate",
    "net_salary_foreign",
    "cost_center_id",
    "department",
    "pension_fund",
    "payment_mode",
    "status",
    "manually_edited",
    "expense_reimbursement",
    "payslip_emailed_at",
    "journal_entry_id",
    "payment_journal_entry_id",
    "paid_at",
    "deduction_notes",
    "overtime_hours",
    "overtime_multiplier",
  ],
  payroll_pension_payments: [
    "company_id",
    "fund",
    "period_year",
    "period_month",
    "payment_date",
    "amount",
    "payment_account_id",
    "reference",
    "created_by",
    "journal_entry_id",
    "status",
    "reversed_at",
  ],
  payroll_settlements: [
    "company_id",
    "employee_id",
    "termination_date",
    "reason",
    "service_days",
    "unpaid_leave_days",
    "gratuity_amount",
    "gratuity_provision_used",
    "notice_pay",
    "leave_encashment",
    "other_additions",
    "deductions",
    "net_amount",
    "breakdown",
    "status",
    "payment_account_id",
    "created_by",
    "created_at",
    "journal_entry_id",
    "payment_journal_entry_id",
    "payment_date",
    "paid_at",
    "reversed_at",
  ],
  payroll_wps_events: ["company_id", "payroll_run_id", "status", "notes", "actor_id"],
  payroll_expiry_alerts: ["company_id", "employee_id", "document_kind", "expiry_date"],
  payroll_settings: ["company_id"],
};

describe("T-754 payroll raw-SQL columns exist in the migrated database", () => {
  it("every payroll service column is created by a migration", async () => {
    const rows = await sql<{ table_name: string; column_name: string }>(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = current_schema() AND table_name = ANY($1)`,
      [Object.keys(PAYROLL_COLUMNS)]
    );
    const have = new Map<string, Set<string>>();
    for (const r of rows) {
      if (!have.has(r.table_name)) have.set(r.table_name, new Set());
      have.get(r.table_name)!.add(r.column_name);
    }
    const missing: string[] = [];
    for (const [table, cols] of Object.entries(PAYROLL_COLUMNS)) {
      const present = have.get(table);
      if (!present) {
        missing.push(`${table} (table missing)`);
        continue;
      }
      for (const c of cols) if (!present.has(c)) missing.push(`${table}.${c}`);
    }
    expect(missing).toEqual([]);
  });
});
