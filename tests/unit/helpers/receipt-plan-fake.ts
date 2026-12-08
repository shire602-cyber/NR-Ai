/**
 * In-memory stand-in for `planReceiptJournal` (server/services/receipt-posting.service.ts) used by
 * the autopilot unit tests, which have no database. It reproduces the plan shape for a VAT
 * registered company with fully recoverable input VAT: expense Dr net, Input VAT Dr vat (flagged
 * systemVat), payment Cr net + vat; with no input VAT account the gross goes to the expense. The
 * blocked / non-recoverable / unregistered-company rules need the real planner and are asserted in
 * tests/db/t573-autopilot-vat-recovery.test.ts.
 */
export interface FakeAccount {
  id: string;
  isVatAccount?: boolean;
  vatType?: string;
  isActive?: boolean;
  isArchived?: boolean;
}

export function makeFakePlanReceiptJournal(getAccounts: () => FakeAccount[]) {
  return async (
    receipt: { amount?: unknown; vatAmount?: unknown; merchant?: unknown },
    opts: { expenseAccountId?: string | null; paymentAccountId: string }
  ) => {
    const r2 = (n: number) => Math.round((n + Number.EPSILON) * 100) / 100;
    const net = r2(Number(receipt.amount) || 0);
    const vat = r2(Number(receipt.vatAmount) || 0);
    const total = r2(net + vat);
    const description = typeof receipt.merchant === "string" ? receipt.merchant : "";
    const expenseAccountId = opts.expenseAccountId ?? null;
    const vatInput = getAccounts().find(
      (a) => a.isVatAccount && a.vatType === "input" && a.isActive && !a.isArchived
    );
    const lines =
      vatInput && vat > 0
        ? [
            { accountId: expenseAccountId, debit: net, credit: 0, description },
            { accountId: vatInput.id, debit: vat, credit: 0, description, systemVat: true },
            { accountId: opts.paymentAccountId, debit: 0, credit: total, description },
          ]
        : [
            { accountId: expenseAccountId, debit: total, credit: 0, description },
            { accountId: opts.paymentAccountId, debit: 0, credit: total, description },
          ];
    return {
      entryDate: new Date(),
      memo: "",
      lines,
      expenseAccountId,
      exchangeRate: 1,
      exchangeRateSource: null,
      baseCurrencyAmount: total,
      vatTreatment: {
        supplyType: "standard",
        vatBaseFils: Math.round(net * 100),
        recoverableVatFils: vatInput ? Math.round(vat * 100) : 0,
        nonRecoverableVatFils: vatInput ? 0 : Math.round(vat * 100),
        netBaseFils: Math.round(net * 100),
        ruleLabel: "test",
        lines: [],
      },
    };
  };
}
