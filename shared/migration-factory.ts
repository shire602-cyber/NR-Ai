/**
 * B3 migration factory: the vocabulary shared by the server and the client (no zod, no drizzle).
 *
 * Scopes, file types, the documented CSV schema (docs/migration-factory.md is generated from the
 * same facts), batch statuses, row error codes and the onboarding checklist. Copy lives in
 * `client/src/locales/{en,ar}/migrationFactory.json` under the keys named here.
 */

export const MIGRATION_SCOPES = ["opening_balances", "balances_ar_ap", "historical"] as const;
export type MigrationScope = (typeof MIGRATION_SCOPES)[number];
/** Scopes a batch can be created with today. `historical` is refused until a later slice. */
export const AVAILABLE_MIGRATION_SCOPES = ["opening_balances", "balances_ar_ap"] as const;

export const MIGRATION_FILE_TYPES = [
  "trial_balance",
  "open_invoices",
  "open_bills",
  "invoice_payments",
  "opening_stock",
] as const;
/**
 * Most open invoices / bills one file may hold. They post together in one transaction (all or
 * nothing) and about 6,000 exhaust the database's locks; the import and the factory share this.
 */
export const MAX_OPEN_DOCUMENT_ROWS = 2000;

export type MigrationFileType = (typeof MIGRATION_FILE_TYPES)[number];

/** Order in which a batch posts its files (stock first: the trial balance checks it). */
export const MIGRATION_POST_ORDER: readonly MigrationFileType[] = [
  "opening_stock",
  "open_invoices",
  "open_bills",
  "trial_balance",
  "invoice_payments",
];

export const MIGRATION_BATCH_STATUSES = [
  "intake",
  "mapping",
  "validated",
  "draft",
  "approved",
  "posting",
  "posted",
  "reversing",
  "reversed",
] as const;
export type MigrationBatchStatus = (typeof MIGRATION_BATCH_STATUSES)[number];

export const MIGRATION_ROW_STATUSES = [
  "valid",
  "unresolved",
  "excluded",
  "duplicate",
  "posted",
  "reversed",
] as const;
export type MigrationRowStatus = (typeof MIGRATION_ROW_STATUSES)[number];

/** Files a scope accepts: `required` must be uploaded before a draft, `optional` may be. */
export const MIGRATION_SCOPE_FILES: Record<
  Exclude<MigrationScope, "historical">,
  { required: readonly MigrationFileType[]; optional: readonly MigrationFileType[] }
> = {
  opening_balances: { required: ["trial_balance"], optional: ["opening_stock"] },
  balances_ar_ap: {
    required: ["trial_balance"],
    optional: ["open_invoices", "open_bills", "invoice_payments", "opening_stock"],
  },
};

export function scopeAcceptsFile(scope: MigrationScope, type: MigrationFileType): boolean {
  if (scope === "historical") return false;
  const f = MIGRATION_SCOPE_FILES[scope];
  return f.required.includes(type) || f.optional.includes(type);
}

// ─── Documented CSV schema ───────────────────────────────────────────────────

export type ColumnFormat = "text" | "money" | "date" | "integer";

export interface ColumnSpec {
  /** Canonical field name; also the header of the template file. */
  field: string;
  required: boolean;
  format: ColumnFormat;
  /** Extra header spellings recognised without a saved mapping (compared in normalised form). */
  aliases: readonly string[];
  /** English description for the documentation. */
  description: string;
  example: string;
}

export interface FileTypeSpec {
  type: MigrationFileType;
  columns: readonly ColumnSpec[];
  /** Fields whose normalised values make the row's natural key (and so its import key). */
  naturalKey: readonly string[];
}

const col = (
  field: string,
  required: boolean,
  format: ColumnFormat,
  example: string,
  description: string,
  aliases: readonly string[] = []
): ColumnSpec => ({ field, required, format, example, description, aliases });

export const MIGRATION_FILE_SPECS: Record<MigrationFileType, FileTypeSpec> = {
  trial_balance: {
    type: "trial_balance",
    naturalKey: ["account_code"],
    columns: [
      col(
        "account_code",
        true,
        "text",
        "1010",
        "Account code in the company's chart of accounts.",
        ["code", "accountcode", "account"]
      ),
      col("account_name", false, "text", "Cash on hand", "Informational; the chart's name wins.", [
        "name",
        "accountname",
      ]),
      col("debit", false, "money", "10000.00", "Debit balance in AED; blank or 0 for a credit.", [
        "debitaed",
        "dr",
      ]),
      col("credit", false, "money", "0.00", "Credit balance in AED; blank or 0 for a debit.", [
        "creditaed",
        "cr",
      ]),
    ],
  },
  open_invoices: {
    type: "open_invoices",
    naturalKey: ["invoice_number"],
    columns: [
      col("invoice_number", true, "text", "INV-1001", "The customer invoice number.", [
        "number",
        "invoiceno",
        "invoicenumber",
      ]),
      col(
        "customer_name",
        true,
        "text",
        "Gulf Retail LLC",
        "Customer name; must match a customer.",
        ["customer", "contact", "contactname"]
      ),
      col("invoice_date", true, "date", "2026-09-15", "Invoice date, YYYY-MM-DD.", ["date"]),
      col("due_date", false, "date", "2026-10-15", "Due date, YYYY-MM-DD.", ["duedate"]),
      col("total", true, "money", "1500.00", "Original invoice total in AED.", ["invoicetotal"]),
      col(
        "amount_outstanding",
        true,
        "money",
        "1500.00",
        "Amount still unpaid at the cut-over date, AED.",
        ["outstanding", "amountdue", "balance", "balancedue"]
      ),
    ],
  },
  open_bills: {
    type: "open_bills",
    naturalKey: ["bill_number"],
    columns: [
      col("bill_number", true, "text", "BILL-7001", "The supplier's bill number.", [
        "number",
        "billno",
        "billnumber",
      ]),
      col(
        "vendor_name",
        true,
        "text",
        "Desert Supplies FZE",
        "Supplier name; must match a vendor.",
        ["vendor", "supplier", "suppliername", "contact"]
      ),
      col("bill_date", true, "date", "2026-09-20", "Bill date, YYYY-MM-DD.", ["date"]),
      col("due_date", false, "date", "2026-10-20", "Due date, YYYY-MM-DD.", ["duedate"]),
      col("total", true, "money", "800.00", "Original bill total in AED.", ["billtotal"]),
      col(
        "amount_outstanding",
        true,
        "money",
        "800.00",
        "Amount still unpaid at the cut-over date, AED.",
        ["outstanding", "amountdue", "balance", "balancedue"]
      ),
    ],
  },
  invoice_payments: {
    type: "invoice_payments",
    naturalKey: ["invoice_number", "payment_date", "amount", "reference"],
    columns: [
      col("invoice_number", true, "text", "INV-1001", "The open invoice the payment settles.", [
        "number",
        "invoiceno",
        "invoicenumber",
      ]),
      col("payment_date", true, "date", "2026-10-05", "Date received, YYYY-MM-DD.", ["date"]),
      col("amount", true, "money", "400.00", "Amount received in AED.", ["paid", "paymentamount"]),
      col(
        "payment_account_code",
        false,
        "text",
        "1010",
        "Cash or bank account the money went to; blank uses the primary bank account.",
        ["account", "bankaccount", "paymentaccount"]
      ),
      col("reference", false, "text", "TRF-88", "Bank or receipt reference.", ["ref", "memo"]),
    ],
  },
  opening_stock: {
    type: "opening_stock",
    naturalKey: ["item_sku"],
    columns: [
      col("item_sku", true, "text", "W-100", "Stock keeping unit; the item is created when new.", [
        "sku",
        "itemcode",
        "code",
      ]),
      col("item_name", true, "text", "Widget 100", "Item name.", ["name", "item", "description"]),
      col("quantity", true, "integer", "40", "Whole units on hand at the cut-over date.", [
        "qty",
        "onhand",
      ]),
      col("unit_cost", true, "money", "25.00", "Cost per unit in AED.", ["cost", "unitprice"]),
    ],
  },
};

export function requiredFields(type: MigrationFileType): string[] {
  return MIGRATION_FILE_SPECS[type].columns.filter((c) => c.required).map((c) => c.field);
}

/** CSV template (header plus one example row) for a file type. */
export function migrationTemplateCsv(type: MigrationFileType): string {
  const cols = MIGRATION_FILE_SPECS[type].columns;
  return `${cols.map((c) => c.field).join(",")}\n${cols.map((c) => c.example).join(",")}\n`;
}

// ─── Row error and discrepancy codes (copy: migrationFactory.rowError.<code>) ─

export const MIGRATION_ROW_ERROR_CODES = [
  "REQUIRED_VALUE_MISSING",
  "INVALID_AMOUNT",
  "INVALID_DATE",
  "INVALID_QUANTITY",
  "NEGATIVE_AMOUNT",
  "DEBIT_AND_CREDIT",
  "ZERO_BALANCE",
  "DUPLICATE_KEY",
  "OUTSTANDING_EXCEEDS_TOTAL",
  "PAYMENTS_DO_NOT_MATCH_TOTAL",
  "UNKNOWN_ACCOUNT",
  "ACCOUNT_NOT_POSTABLE",
  "UNKNOWN_CUSTOMER",
  "UNKNOWN_VENDOR",
  "DOCUMENT_EXISTS",
  "UNKNOWN_INVOICE",
  "PAYMENT_BEFORE_INVOICE_DATE",
  "PAYMENT_EXCEEDS_OUTSTANDING",
  "PAYMENT_ACCOUNT_INVALID",
  "DOCUMENT_AFTER_CUT_OVER",
  "PRODUCT_HAS_STOCK",
  "PRODUCT_NOT_STOCKED",
  "CSV_UNREADABLE",
  "COLUMN_MISSING",
  "ALREADY_IMPORTED",
] as const;
export type MigrationRowErrorCode = (typeof MIGRATION_ROW_ERROR_CODES)[number];

/** Row errors that a customer may resolve by creating the missing party / mapping the account. */
export const RESOLVABLE_ROW_ERRORS: Record<string, readonly MigrationResolutionAction[]> = {
  UNKNOWN_ACCOUNT: ["map_account", "exclude"],
  UNKNOWN_CUSTOMER: ["create_party", "exclude"],
  UNKNOWN_VENDOR: ["create_party", "exclude"],
};

export const MIGRATION_RESOLUTION_ACTIONS = ["exclude", "create_party", "map_account"] as const;
export type MigrationResolutionAction = (typeof MIGRATION_RESOLUTION_ACTIONS)[number];

export const MIGRATION_CONTROL_NAMES = [
  "tb_balanced",
  "tb_debit_total",
  "tb_credit_total",
  "ar_total",
  "ap_total",
  "stock_value",
  "tb_ar_vs_documents",
  "tb_ap_vs_documents",
  "tb_inventory_vs_stock",
  "control_missing",
] as const;
export type MigrationControlName = (typeof MIGRATION_CONTROL_NAMES)[number];

export interface ControlDiscrepancy {
  control: MigrationControlName;
  expectedFils: number;
  actualFils: number;
  /** actual - expected, fils. */
  differenceFils: number;
  /** Set for `control_missing`: the signed control that was not recorded. */
  missing?: string;
}

// ─── Onboarding checklist ────────────────────────────────────────────────────

export const MIGRATION_CHECKLIST_STEPS = [
  "intake",
  "sources",
  "mapping",
  "resolve",
  "controls",
  "validate",
  "draft",
  "approve",
  "post",
  "tie_out",
  "signoff",
] as const;
export type MigrationChecklistStep = (typeof MIGRATION_CHECKLIST_STEPS)[number];

export interface MigrationChecklistItem {
  key: MigrationChecklistStep;
  /** `migrationFactory.checklist.<key>.title` */
  titleKey: string;
  /** `migrationFactory.checklist.<key>.body` */
  bodyKey: string;
  done: boolean;
}

export interface MigrationChecklistInput {
  scope: MigrationScope;
  status: MigrationBatchStatus;
  uploaded: readonly MigrationFileType[];
  /** Uploaded files that still have a file-level issue (a column that could not be mapped). */
  filesWithIssues: number;
  unresolvedRows: number;
  controlsSigned: boolean;
  discrepancyCount: number;
  tieOutOk: boolean | null;
  completed: boolean;
}

const RANK: Record<MigrationBatchStatus, number> = {
  intake: 0,
  mapping: 1,
  validated: 2,
  draft: 3,
  approved: 4,
  posting: 4,
  posted: 5,
  reversing: 5,
  reversed: 0,
};

/** Checklist items with their completion state, in the order a migration is worked. */
export function buildMigrationChecklist(i: MigrationChecklistInput): MigrationChecklistItem[] {
  const accepted = i.scope === "historical" ? null : MIGRATION_SCOPE_FILES[i.scope];
  const haveRequired = !!accepted && accepted.required.every((t) => i.uploaded.includes(t));
  const rank = RANK[i.status];
  const reversed = i.status === "reversed";
  const done: Record<MigrationChecklistStep, boolean> = {
    intake: true,
    sources: haveRequired,
    mapping: haveRequired && i.filesWithIssues === 0,
    resolve: haveRequired && i.unresolvedRows === 0,
    controls: i.controlsSigned,
    validate: !reversed && rank >= 2 && i.discrepancyCount === 0 && i.unresolvedRows === 0,
    draft: !reversed && rank >= 3,
    approve: !reversed && rank >= 4,
    post: !reversed && rank >= 5,
    tie_out: !reversed && i.tieOutOk === true,
    signoff: !reversed && i.completed,
  };
  return MIGRATION_CHECKLIST_STEPS.map((key) => ({
    key,
    titleKey: `migrationFactory.checklist.${key}.title`,
    bodyKey: `migrationFactory.checklist.${key}.body`,
    done: done[key],
  }));
}
