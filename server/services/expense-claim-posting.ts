// Pure logic for posting an approved expense claim to the general ledger
// (audit finding S-H6 — approval previously changed status but posted NO GL
// entry, so company expenses and the liability to the employee never hit the
// books). Side-effect free so it can be unit tested without a database.
//
// Posting model (on approval):
//   Dr  Expense account (per item category)      net amount
//   Dr  Input VAT (recoverable)                  item VAT
//   Cr  Employee Reimbursements Payable          gross (net + VAT)
// The liability is later cleared on reimbursement (Dr payable / Cr bank).

import { ACCOUNT_CODES } from "../constants";
import { journalLine } from "@shared/journal-memo";

export type ExpenseClaimItem = {
  category?: string | null;
  amount?: number | string | null;
  vatAmount?: number | string | null;
  description?: string | null;
};

export type JournalLine = {
  accountCode: string;
  debit: number;
  credit: number;
  description: string;
  lineKey?: string;
  lineParams?: Record<string, string>;
};

const round2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
const num = (v: unknown) => {
  const n = Number(v ?? 0);
  return Number.isFinite(n) ? n : 0;
};

/**
 * Map a free-text expense-claim category to a default chart-of-accounts
 * expense code. Unknown / blank categories fall back to Office Supplies (5050),
 * a neutral operating-expense bucket.
 */
export function mapExpenseCategoryToCode(category: string | null | undefined): string {
  const c = (category ?? "").trim().toLowerCase();
  if (!c) return "5050";
  // Word-boundary matches only (T-270): free text such as "Education",
  // "Coffee" or "uploads" must not hit short tokens like du, fee or ads.
  if (
    /\b(travel|flight|airfare|hotel|accommodation|lodging|taxi|uber|careem|parking|visa|mileage|fuel|transport|meal|food|entertain)/.test(
      c
    )
  )
    return "5090";
  // Car rental is travel, not premises rent; check it before rent.
  if (/\b(rent(al)?\s+(a\s+)?(car|vehicle)|(car|vehicle)\s+(rent|hire)|hire\s+(a\s+)?car)/.test(c))
    return "5090";
  if (/\b(rent|lease)/.test(c)) return "5010";
  if (/\b(util|electric|water|cooling|dewa|sewa)/.test(c)) return "5030";
  if (/\b(phone|telephone|internet|telecom|mobile|etisalat)|\b(sim|du)\b/.test(c)) return "5040";
  if (/\b(market|advert|promo|campaign)|\bads?\b/.test(c)) return "5060";
  if (/\b(legal|consult|account|audit|professional|advisor)/.test(c)) return "5070";
  if (/\b(software|saas|subscription|licen[sc]e)|\bapps?\b/.test(c)) return "5080";
  if (/\b(office|stationery|suppl|printing|courier|postage)/.test(c)) return "5050";
  if (/\b(bank|charge|fee)/.test(c)) return "5110";
  return "5050";
}

/**
 * Build the balanced GL legs for an approved expense claim. `resolveByCode`
 * returns the account id for a chart code (or null if absent). Fails hard if a
 * required account is missing rather than posting an unbalanced entry.
 */
export function buildExpenseClaimJournalLines(args: {
  items: ExpenseClaimItem[];
  resolveByCode: (code: string) => string | null | undefined;
  memoPrefix?: string;
}):
  | {
      ok: true;
      lines: Array<{ accountId: string; debit: number; credit: number; description: string }>;
    }
  | { ok: false; status: number; code: string; message: string } {
  const { items, resolveByCode } = args;
  if (!items || items.length === 0) {
    return {
      ok: false,
      status: 422,
      code: "NO_ITEMS",
      message: "Expense claim has no line items to post.",
    };
  }

  const reimbursementId = resolveByCode(ACCOUNT_CODES.EMP_REIMBURSEMENT_PAYABLE);
  if (!reimbursementId) {
    return {
      ok: false,
      status: 422,
      code: "REIMBURSEMENT_ACCOUNT_MISSING",
      message:
        "Cannot post expense claim: the Employee Reimbursements Payable account " +
        `(${ACCOUNT_CODES.EMP_REIMBURSEMENT_PAYABLE}) is missing. Seed the default chart of accounts first.`,
    };
  }

  // Aggregate net amounts per expense account, plus total recoverable VAT.
  const expenseByCode = new Map<string, number>();
  let totalVat = 0;
  let totalGross = 0;
  for (const item of items) {
    const net = round2(num(item.amount));
    const vat = round2(num(item.vatAmount));
    const code = mapExpenseCategoryToCode(item.category);
    expenseByCode.set(code, round2((expenseByCode.get(code) ?? 0) + net));
    totalVat = round2(totalVat + vat);
    totalGross = round2(totalGross + net + vat);
  }

  const lines: Array<{ accountId: string; debit: number; credit: number; description: string }> =
    [];
  for (const [code, amount] of expenseByCode.entries()) {
    if (amount === 0) continue;
    const accountId = resolveByCode(code);
    if (!accountId) {
      return {
        ok: false,
        status: 422,
        code: "EXPENSE_ACCOUNT_MISSING",
        message: `Cannot post expense claim: expense account ${code} is missing from the chart of accounts.`,
      };
    }
    lines.push({
      accountId,
      debit: amount,
      credit: 0,
      ...journalLine("claimExpense", { code }),
    });
  }

  if (totalVat > 0) {
    const vatId = resolveByCode(ACCOUNT_CODES.VAT_INPUT);
    if (!vatId) {
      return {
        ok: false,
        status: 422,
        code: "INPUT_VAT_ACCOUNT_MISSING",
        message:
          "Cannot post expense claim: Input VAT account is missing from the chart of accounts.",
      };
    }
    lines.push({
      accountId: vatId,
      debit: totalVat,
      credit: 0,
      ...journalLine("claimInputVat"),
    });
  }

  lines.push({
    accountId: reimbursementId,
    debit: 0,
    credit: totalGross,
    ...journalLine("claimOwed"),
  });

  const dr = round2(lines.reduce((s, l) => s + l.debit, 0));
  const cr = round2(lines.reduce((s, l) => s + l.credit, 0));
  if (Math.abs(dr - cr) > 0.01) {
    return {
      ok: false,
      status: 500,
      code: "UNBALANCED_EXPENSE_CLAIM",
      message: `Expense claim entry is unbalanced (debits ${dr} vs credits ${cr}).`,
    };
  }
  return { ok: true, lines };
}

// ─── W3-B: integer-fils posting plans (R04-03, R04-20) ───────────────────────

export type ExpenseClaimItemFils = {
  category?: string | null;
  /** Net amount in base-currency fils. */
  amountFils: number;
  /** VAT in base-currency fils. */
  vatFils: number;
  /** Input VAT is recoverable only with a valid tax invoice; otherwise it is part of the cost. */
  vatRecoverable: boolean;
};

export type FilsJournalLine = {
  accountId: string;
  debitFils?: number;
  creditFils?: number;
  description: string;
  lineKey?: string;
  lineParams?: Record<string, string>;
  /** C1: the recoverable input VAT this plan derives (the kernel lets it sit on 1050). */
  systemVat?: boolean;
};

/**
 * Approval entry in integer fils: Dr expense per category (net + non-recoverable VAT),
 * Dr Input VAT (recoverable only), Cr 2045 Employee Reimbursements Payable (gross).
 */
export function buildExpenseClaimApprovalLines(args: {
  items: ExpenseClaimItemFils[];
  resolveByCode: (code: string) => string | null | undefined;
}):
  | { ok: true; lines: FilsJournalLine[]; grossFils: number }
  | { ok: false; status: number; code: string; message: string } {
  const { items, resolveByCode } = args;
  if (!items || items.length === 0) {
    return {
      ok: false,
      status: 422,
      code: "NO_ITEMS",
      message: "Expense claim has no line items to post.",
    };
  }
  const payable = resolveByCode(ACCOUNT_CODES.EMP_REIMBURSEMENT_PAYABLE);
  if (!payable) {
    return {
      ok: false,
      status: 422,
      code: "REIMBURSEMENT_ACCOUNT_MISSING",
      message: `Employee Reimbursements Payable (${ACCOUNT_CODES.EMP_REIMBURSEMENT_PAYABLE}) is missing.`,
    };
  }
  const byCode = new Map<string, number>();
  let recoverable = 0;
  let gross = 0;
  for (const item of items) {
    if (item.amountFils < 0 || item.vatFils < 0) {
      return {
        ok: false,
        status: 400,
        code: "NEGATIVE_AMOUNT",
        message: "Expense amounts cannot be negative.",
      };
    }
    const code = mapExpenseCategoryToCode(item.category);
    const cost = item.amountFils + (item.vatRecoverable ? 0 : item.vatFils);
    byCode.set(code, (byCode.get(code) ?? 0) + cost);
    if (item.vatRecoverable) recoverable += item.vatFils;
    gross += item.amountFils + item.vatFils;
  }
  const lines: FilsJournalLine[] = [];
  for (const [code, fils] of byCode) {
    if (fils === 0) continue;
    const id = resolveByCode(code);
    if (!id) {
      return {
        ok: false,
        status: 422,
        code: "EXPENSE_ACCOUNT_MISSING",
        message: `Expense account ${code} is missing.`,
      };
    }
    lines.push({ accountId: id, debitFils: fils, ...journalLine("claimExpense", { code }) });
  }
  if (recoverable > 0) {
    const vat = resolveByCode(ACCOUNT_CODES.VAT_INPUT);
    if (!vat) {
      return {
        ok: false,
        status: 422,
        code: "INPUT_VAT_ACCOUNT_MISSING",
        message: "Input VAT account is missing.",
      };
    }
    lines.push({
      accountId: vat,
      debitFils: recoverable,
      systemVat: true,
      ...journalLine("claimInputVat"),
    });
  }
  if (gross <= 0) {
    return {
      ok: false,
      status: 422,
      code: "CLAIM_ZERO_TOTAL",
      message: "Expense claim total is zero.",
    };
  }
  lines.push({
    accountId: payable,
    creditFils: gross,
    ...journalLine("claimOwed"),
  });
  return { ok: true, lines, grossFils: gross };
}

/** Reimbursement entry: Dr 2045 (the approval credit) / Cr chosen cash or bank account. */
export function buildExpenseClaimPaymentLines(args: {
  payableAccountId: string;
  paymentAccountId: string;
  amountFils: number;
  claimNumber: string;
}): FilsJournalLine[] {
  return [
    {
      accountId: args.payableAccountId,
      debitFils: args.amountFils,
      ...journalLine("reimbursementClear", { ref: args.claimNumber }),
    },
    {
      accountId: args.paymentAccountId,
      creditFils: args.amountFils,
      ...journalLine("reimbursementPaid", { ref: args.claimNumber }),
    },
  ];
}

/**
 * W5-C (R14-16): reimbursement of a foreign-currency claim paid FROM a bank account in that
 * currency. The accrual credited 2045 at the expense-date rate(s) (`accruedFils`, base
 * currency); the cash leg is the foreign amount at the payment-date rate (fx.getRate), tagged
 * with the foreign currency so the bank's currency balance moves. The difference is realised
 * FX: cash above the accrual is a loss, below it a gain. Paying from a base-currency account
 * settles the accrual exactly (buildExpenseClaimPaymentLines) — no FX arises.
 */
export function buildExpenseClaimFxPaymentLines(args: {
  payableAccountId: string;
  paymentAccountId: string;
  accruedFils: number;
  foreignCurrency: string;
  foreignFils: number;
  /** Payment-date rate: base units per 1 foreign unit (6 dp string). */
  paymentRate: string;
  /** Base fils of the foreign amount at the payment rate (caller converts with fx). */
  cashBaseFils: number;
  fxGainAccountId: string;
  fxLossAccountId: string;
  claimNumber: string;
}): Array<
  FilsJournalLine & { foreignCurrency?: string; foreignCredit?: string; exchangeRate?: string }
> {
  const diff = args.cashBaseFils - args.accruedFils; // > 0 loss, < 0 gain
  const foreignMajor = (args.foreignFils / 100).toFixed(2);
  const lines: Array<
    FilsJournalLine & { foreignCurrency?: string; foreignCredit?: string; exchangeRate?: string }
  > = [
    {
      accountId: args.payableAccountId,
      debitFils: args.accruedFils,
      ...journalLine("reimbursementClear", { ref: args.claimNumber }),
    },
    {
      accountId: args.paymentAccountId,
      creditFils: args.cashBaseFils,
      ...journalLine("reimbursementPaidFx", {
        ref: args.claimNumber,
        currency: args.foreignCurrency,
      }),
      foreignCurrency: args.foreignCurrency,
      foreignCredit: foreignMajor,
      exchangeRate: args.paymentRate,
    },
  ];
  if (diff > 0) {
    lines.push({
      accountId: args.fxLossAccountId,
      debitFils: diff,
      ...journalLine("reimbursementFxLoss", { ref: args.claimNumber }),
    });
  } else if (diff < 0) {
    lines.push({
      accountId: args.fxGainAccountId,
      creditFils: -diff,
      ...journalLine("reimbursementFxGain", { ref: args.claimNumber }),
    });
  }
  return lines;
}
