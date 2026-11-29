/**
 * B3 migration factory: batch totals and signed control totals (pure).
 *
 * The customer signs control totals (trial balance debit and credit, A/R, A/P, stock value). The
 * batch computes the same figures from its own rows and `compareControls` names every
 * difference: which control, the signed (expected) figure, the computed (actual) figure and the
 * difference in fils. Any discrepancy blocks approval and sign-off.
 */
import type {
  ControlDiscrepancy,
  MigrationFileType,
  MigrationRowStatus,
} from "../../../shared/migration-factory";

/** What an account is for the cross-checks (receivable / payable / inventory control ledger). */
export type ControlKind = "receivables" | "payables" | "inventory" | null;

export interface TotalsRow {
  fileType: MigrationFileType;
  status: MigrationRowStatus;
  data: Record<string, unknown>;
}

export interface ComputedTotals {
  tbDebitFils: number;
  tbCreditFils: number;
  /** Net debit of the trial balance lines on receivable accounts. */
  tbArFils: number;
  /** Net credit of the trial balance lines on payable accounts. */
  tbApFils: number;
  /** Net debit of the trial balance lines on inventory accounts. */
  tbInventoryFils: number;
  arFils: number;
  apFils: number;
  stockValueFils: number;
  /** Payments dated after the cut-over, posted through invoices.recordPayment. */
  paymentsAfterCutOverFils: number;
  counts: Partial<Record<MigrationFileType, number>>;
}

export interface SignedControls {
  tbDebitFils?: number | null;
  tbCreditFils?: number | null;
  arFils?: number | null;
  apFils?: number | null;
  stockValueFils?: number | null;
  signedBy: string;
  signedOn: string;
  evidenceRef?: string | null;
  recordedBy?: string | null;
  recordedAt?: string | null;
}

/** Rows that count toward the totals: importable now, or already posted by this batch. */
const COUNTED: ReadonlySet<MigrationRowStatus> = new Set(["valid", "posted"]);

export function computeTotals(
  rows: readonly TotalsRow[],
  kindOfAccount: (accountCode: string) => ControlKind,
  cutOverDate: string
): ComputedTotals {
  const t: ComputedTotals = {
    tbDebitFils: 0,
    tbCreditFils: 0,
    tbArFils: 0,
    tbApFils: 0,
    tbInventoryFils: 0,
    arFils: 0,
    apFils: 0,
    stockValueFils: 0,
    paymentsAfterCutOverFils: 0,
    counts: {},
  };
  for (const r of rows) {
    if (!COUNTED.has(r.status)) continue;
    t.counts[r.fileType] = (t.counts[r.fileType] ?? 0) + 1;
    const d = r.data;
    switch (r.fileType) {
      case "trial_balance": {
        const debit = Number(d.debitFils ?? 0);
        const credit = Number(d.creditFils ?? 0);
        t.tbDebitFils += debit;
        t.tbCreditFils += credit;
        const kind = kindOfAccount(String(d.accountCode ?? ""));
        if (kind === "receivables") t.tbArFils += debit - credit;
        else if (kind === "payables") t.tbApFils += credit - debit;
        else if (kind === "inventory") t.tbInventoryFils += debit - credit;
        break;
      }
      case "open_invoices":
        t.arFils += Number(d.outstandingFils ?? 0);
        break;
      case "open_bills":
        t.apFils += Number(d.outstandingFils ?? 0);
        break;
      case "opening_stock":
        t.stockValueFils += Number(d.valueFils ?? 0);
        break;
      case "invoice_payments":
        if (String(d.paymentDate ?? "") > cutOverDate) {
          t.paymentsAfterCutOverFils += Number(d.amountFils ?? 0);
        }
        break;
    }
  }
  return t;
}

const diff = (
  control: ControlDiscrepancy["control"],
  expectedFils: number,
  actualFils: number
): ControlDiscrepancy => ({
  control,
  expectedFils,
  actualFils,
  differenceFils: actualFils - expectedFils,
});

/**
 * Compare the computed totals with the signed controls. `present` is the set of file types the
 * batch has rows for. Returns [] only when everything ties; the order is stable.
 */
export function compareControls(
  controls: SignedControls | null,
  totals: ComputedTotals,
  present: ReadonlySet<MigrationFileType>
): ControlDiscrepancy[] {
  const out: ControlDiscrepancy[] = [];
  const hasTb = present.has("trial_balance");
  // An unbalanced trial balance is blocked whatever was signed.
  if (hasTb && totals.tbDebitFils !== totals.tbCreditFils) {
    out.push(diff("tb_balanced", totals.tbDebitFils, totals.tbCreditFils));
  }
  const signed: Array<{
    control: ControlDiscrepancy["control"];
    field: keyof SignedControls;
    actual: number;
    needed: boolean;
  }> = [
    { control: "tb_debit_total", field: "tbDebitFils", actual: totals.tbDebitFils, needed: hasTb },
    {
      control: "tb_credit_total",
      field: "tbCreditFils",
      actual: totals.tbCreditFils,
      needed: hasTb,
    },
    {
      control: "ar_total",
      field: "arFils",
      actual: totals.arFils,
      needed: present.has("open_invoices"),
    },
    {
      control: "ap_total",
      field: "apFils",
      actual: totals.apFils,
      needed: present.has("open_bills"),
    },
    {
      control: "stock_value",
      field: "stockValueFils",
      actual: totals.stockValueFils,
      needed: present.has("opening_stock"),
    },
  ];
  for (const s of signed) {
    const value = controls ? (controls[s.field] as number | null | undefined) : undefined;
    if (value === undefined || value === null) {
      if (s.needed) {
        out.push({
          control: "control_missing",
          expectedFils: 0,
          actualFils: s.actual,
          differenceFils: s.actual,
          missing: String(s.field),
        });
      }
      continue;
    }
    if (value !== s.actual) out.push(diff(s.control, value, s.actual));
  }
  // The trial balance's own control lines must equal the documents that carry them.
  if (hasTb) {
    if (totals.tbArFils !== totals.arFils) {
      out.push(diff("tb_ar_vs_documents", totals.tbArFils, totals.arFils));
    }
    if (totals.tbApFils !== totals.apFils) {
      out.push(diff("tb_ap_vs_documents", totals.tbApFils, totals.apFils));
    }
    if (totals.tbInventoryFils !== totals.stockValueFils) {
      out.push(diff("tb_inventory_vs_stock", totals.tbInventoryFils, totals.stockValueFils));
    }
  }
  return out;
}

/** Totals as a plain JSON-able object for the batch row. */
export function totalsForStorage(t: ComputedTotals): Record<string, unknown> {
  return { ...t };
}
